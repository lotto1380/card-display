/* Card Display — web app UI. Image work is in pipeline.js, text and OCR in
   ocr.js, storage in storage.js; each attaches one namespace to window and
   loads before this file. Everything runs on the device; nothing is uploaded. */
(() => {
  'use strict';

  const APP_VERSION = '0.9.0';

  const { INKS, PALETTE, buildTestPattern, buildTextCard, bytesToCanvas, canvasToPngBytes, cleanPaper, convertForPanel, detectCard, drawScaled, findCardQuad, fitToCard, inspectImage, makeCanvas, measureInks, prepareCorner, prepareForOcr, preparePhoto, rotateCanvas, snapToPalette, straightenCard, trimBorder } = window.CDPipeline;
  const { checkLight, evenLight, isBlurry, mergeCards, readLight } = window.CDLight;
  const { copyPatterns, exceptClause, mergeCopy, mergeDraft, ocr, parseOcrText } = window.CDOcr;
  const { initStorage, repo, store } = window.CDStorage;

  const GAMES = {
    mtg: { label: 'Magic: The Gathering', short: 'MTG' },
    swu: { label: 'Star Wars: Unlimited', short: 'SWU' },
    custom: { label: 'Other game', short: 'Other' },
  };

  function safeName(name) {
    return name.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '') || 'card';
  }

  // ---------------------------------------------------------------------------
  // Transfer adapters. Direct NFC transfer to the Santek display needs the
  // vendor SDK inside a native shell (Capacitor plugin); until then the PNG is
  // handed to the Santek EZ Sign app through the share sheet or a download.
  // ---------------------------------------------------------------------------
  const transfer = {
    share: {
      id: 'share', label: 'Send to EZ Sign app',
      isAvailable() {
        if (!navigator.share || !navigator.canShare) return false;
        try { return navigator.canShare({ files: [new File([new Uint8Array([137, 80, 78, 71])], 'probe.png', { type: 'image/png' })] }); }
        catch (e) { return false; }
      },
      async send(pngBytes, filename) {
        const file = new File([pngBytes], filename, { type: 'image/png' });
        await navigator.share({ files: [file], title: filename });
      },
    },
    download: {
      id: 'download', label: 'Download PNG',
      isAvailable() { return true; },
      async send(pngBytes, filename) {
        const url = URL.createObjectURL(new Blob([pngBytes], { type: 'image/png' }));
        const a = document.createElement('a');
        a.href = url; a.download = filename; a.rel = 'noopener';
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10000);
      },
    },
    nfc: null, // Santek EZ Sign: ISO-DEP APDU transfer; Web NFC is NDEF-only and iOS has none.
  };

  // ---------------------------------------------------------------------------
  // UI
  // ---------------------------------------------------------------------------
  const $ = id => document.getElementById(id);
  const screens = ['home', 'library', 'camera', 'review', 'final', 'copystep', 'copy', 'settings'];
  const state = { screen: 'home', game: null, review: null, current: null, currentCanvas: null, copy: null, history: [], ocrJob: 0 };

  function show(screen, title) {
    if (state.screen === 'camera' && screen !== 'camera') camera.stop();
    for (const s of screens) $('screen-' + s).hidden = s !== screen;
    state.screen = screen;
    $('title').textContent = title || 'Card Display';
    $('btn-back').hidden = screen === 'home';
    $('btn-settings').hidden = screen === 'settings';
    window.scrollTo(0, 0);
  }

  let toastTimer;
  function toast(message, ms = 3200) {
    const t = $('toast');
    t.textContent = message; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { t.hidden = true; }, ms);
  }

  function formatDate(ts) {
    try { return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' }); } catch (e) { return ''; }
  }

  // Per-viewer preferences in localStorage; every access may throw (private mode, blocked storage).
  const prefs = {
    get(key, fallback) {
      try { const v = localStorage.getItem('card_display.' + key); return v === null ? fallback : JSON.parse(v); } catch (e) { return fallback; }
    },
    set(key, value) {
      try { localStorage.setItem('card_display.' + key, JSON.stringify(value)); } catch (e) { /* not remembered */ }
    },
  };

  // Library thumbnails: 96×128, smoothly downscaled so the dither averages into
  // tones. Cached per record id (as a promise of an object URL) for the session.
  const thumbs = new Map();
  function thumbnailUrl(record) {
    if (!thumbs.has(record.id)) {
      const job = (async () => {
        const full = await bytesToCanvas(await repo.imageBytes(record));
        const small = drawScaled(full, 0, 0, full.width, full.height, 96, 128);
        const blob = await new Promise(r => small.toBlob(r, 'image/png'));
        if (!blob) throw new Error('thumbnail encode failed');
        return URL.createObjectURL(blob);
      })();
      job.catch(() => thumbs.delete(record.id));
      thumbs.set(record.id, job);
    }
    return thumbs.get(record.id);
  }
  function dropThumbs(id) {
    for (const [key, job] of thumbs) {
      if (id && key !== id) continue;
      job.then(url => URL.revokeObjectURL(url), () => {});
      thumbs.delete(key);
    }
  }

  // Home
  for (const tile of document.querySelectorAll('.tile')) {
    tile.addEventListener('click', () => openLibrary(tile.dataset.game));
  }

  async function openLibrary(game) {
    if (state.review) endReview(); // left through Settings
    state.game = game;
    state.copy = null;
    $('search').value = '';
    show('library', GAMES[game].short);
    await renderLibrary();
  }

  async function renderLibrary() {
    const list = $('list');
    const query = $('search').value.trim().toLowerCase();
    const all = await repo.all(state.game);
    let records = all;
    if (query) records = records.filter(r => `${r.name} ${r.typeLine} ${r.rulesText}`.toLowerCase().includes(query));
    else records = records.slice(0, 10);
    $('list-label').textContent = query ? `${records.length} match${records.length === 1 ? '' : 'es'}` : 'Recently used';
    list.replaceChildren();
    if (!records.length) {
      const empty = document.createElement('div');
      empty.className = 'empty';
      const strong = document.createElement('strong');
      const span = document.createElement('span'); span.className = 'small';
      strong.textContent = query ? 'No matches' : 'No cards yet';
      span.textContent = query ? 'Try a shorter search.' : 'Scan a card to make your first four-color image.';
      empty.append(strong, span);
      list.append(empty);
      return;
    }
    const versionCount = new Map();
    for (const r of all) versionCount.set(r.name.toLowerCase(), (versionCount.get(r.name.toLowerCase()) || 0) + 1);
    for (const r of records) {
      const row = document.createElement('button');
      row.type = 'button'; row.className = 'row';
      const thumb = document.createElement('img');
      thumb.className = 'thumb'; thumb.alt = '';
      const t = document.createElement('div'); t.className = 't';
      const n = document.createElement('div'); n.className = 'n'; n.textContent = r.name;
      const m = document.createElement('div'); m.className = 'm';
      m.textContent = [r.typeLine, formatDate(r.updatedAt)].filter(Boolean).join(' · ');
      t.append(n, m);
      const chip = document.createElement('span');
      chip.className = 'chip' + (r.isCopy ? ' copy' : '');
      const versions = versionCount.get(r.name.toLowerCase()) || 1;
      chip.textContent = r.isCopy ? 'Copy' : (versions > 1 ? `${versions} versions` : 'Scan');
      row.append(thumb, t, chip);
      row.addEventListener('click', () => openFinal(r));
      list.append(row);
      thumbnailUrl(r).then(url => { thumb.src = url; }, () => { thumb.alt = 'Unreadable'; });
    }
  }
  $('search').addEventListener('input', () => { renderLibrary(); });

  // Sleeve warning, then camera
  $('btn-scan').addEventListener('click', () => { $('sheet').hidden = false; $('btn-sheet-continue').focus(); });
  function closeSheet() {
    $('sheet').hidden = true;
    if (state.copy) state.copy.scanning = false;
  }
  $('btn-sheet-cancel').addEventListener('click', closeSheet);
  $('sheet').addEventListener('click', e => { if (e.target === $('sheet')) closeSheet(); });
  $('btn-sheet-continue').addEventListener('click', () => { $('sheet').hidden = true; openCamera(); });

  // Camera
  const camera = {
    stream: null,
    async start() {
      const video = $('camera-video');
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error('unsupported');
      this.stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 2048 }, height: { ideal: 1536 } },
        audio: false,
      });
      video.srcObject = this.stream;
      await video.play();
    },
    stop() {
      if (this.stream) { for (const t of this.stream.getTracks()) t.stop(); this.stream = null; }
      const video = $('camera-video');
      if (video.srcObject) video.srcObject = null;
    },
    frame() {
      const video = $('camera-video');
      const c = makeCanvas(video.videoWidth, video.videoHeight);
      c.getContext('2d').drawImage(video, 0, 0);
      return c;
    },
  };

  async function openCamera() {
    const second = !!state.review;
    show('camera', second ? 'Second photo' : state.copy && state.copy.scanning ? COPY_STEPS[state.copy.step].title : 'Scan card');
    $('camera-hint').textContent = second
      ? 'Leave the card where it is. Move the phone a little to one side, so the glare lands somewhere else on the card.'
      : 'Lay the card on plain white paper with a little of the paper showing on every side. Hold the phone straight above it, out of the lamp light.';
    const msg = $('camera-msg');
    msg.hidden = true;
    $('btn-capture').disabled = false;
    try {
      await camera.start();
    } catch (e) {
      $('btn-capture').disabled = true;
      msg.textContent = e && e.message === 'unsupported'
        ? 'Live preview is not available in this browser. Use the camera app instead.'
        : 'Camera access was not allowed. Use the camera app or choose a photo instead.';
      msg.hidden = false;
    }
  }

  $('btn-capture').addEventListener('click', async () => {
    const video = $('camera-video');
    if (!video.videoWidth) { toast('The camera is still starting.'); return; }
    const frame = camera.frame();
    camera.stop();
    await processSource(frame);
  });
  $('btn-camera-app').addEventListener('click', () => { camera.stop(); $('file-camera').value = ''; $('file-camera').click(); });
  $('btn-choose').addEventListener('click', () => { camera.stop(); $('file-library').value = ''; $('file-library').click(); });
  $('file-camera').addEventListener('change', e => handleFile(e.target.files && e.target.files[0]));
  $('file-library').addEventListener('change', e => handleFile(e.target.files && e.target.files[0]));

  async function handleFile(file) {
    if (!file) return;
    const url = URL.createObjectURL(file);
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      await processSource(img);
      img.src = '';
    } catch (e) {
      toast('That photo could not be read. Try again with a JPEG or PNG.');
    } finally { URL.revokeObjectURL(url); }
  }

  async function processSource(source) {
    if (state.copy && state.copy.scanning) { copyScanned(source); return; }
    if (state.review) { await addSecondPhoto(source); return; }
    toast('Processing photo…', 8000);
    try {
      const quality = inspectImage(source);
      const found = findCardQuad(source);
      const straight = detectCard(source, found);
      // Both crops are made now; the corner editor keeps its own copy of the
      // photo in memory until this review ends. Nothing is stored.
      state.review = {
        outputs: { full: preparePhoto(source, { crop: 'full' }), auto: null, manual: null }, crop: straight ? 'auto' : 'manual',
        unmarked: !straight, // no card found: the user marks the corners, or picks Full frame, before saving
        guessed: !!found && !straight, // the handles start on the app's best guess
        warnings: quality.warnings, edit: cornerSetup(source, found), autoText: {},
        cards: {}, light: 'even', second: null, // cards: per crop, the straightened card and how the light fell on it
      };
      let card = null;
      if (straight) {
        // Judge the card alone: white paper around it is neither glare nor blur.
        state.review.warnings = isBlurry(straight) ? ['The image may be blurry. Hold the phone steady and retake it.'] : [];
        state.review.cards.auto = { straight, light: readLight(source, found.corners) };
        card = finishCard('auto');
      }
      // OCR reads the straightened card when there is one.
      state.review.ocrCanvas = prepareForOcr(card || source);
      state.review.ocrCorner = card && card.height > card.width ? prepareCorner(card) : null; // P/T sits bottom-right on portrait cards
      $('toast').hidden = true;
      openReview();
    } catch (e) {
      endReview();
      toast('That photo could not be processed.');
    }
  }

  // Straightened card → even light → second photo → output, for one crop. Runs
  // again when the light switch, the corners or the second photo change.
  function finishCard(kind) {
    const { cards, light, second, outputs, edit } = state.review, entry = cards[kind];
    const evened = light === 'even' ? evenLight(entry.straight, entry.light) : entry.straight;
    let card = evened;
    entry.filled = null;
    if (second) {
      const other = light === 'even' ? evenLight(second.straight, second.light) : second.straight;
      const merged = mergeCards(evened, other, light === 'even' && !!entry.light && !!second.light);
      if (merged) { card = merged.card; entry.filled = merged.filled; }
    }
    entry.changed = light === 'shot' ? evenLight(entry.straight, entry.light) !== entry.straight : evened !== entry.straight;
    entry.warnings = checkLight(card, entry.light, evened !== entry.straight, entry.filled !== null);
    outputs[kind] = preparePhoto(edit.photo, { card, trim: kind === 'auto' });
    return card;
  }

  // Both crops again, then the text of the one on screen.
  function refinish() {
    const { cards, crop } = state.review;
    let shown = null;
    for (const kind of Object.keys(cards)) { const card = finishCard(kind); if (kind === crop) shown = card; }
    drawReview();
    if (shown) readReviewText(prepareForOcr(shown), shown.height > shown.width ? prepareCorner(shown) : null);
  }

  // A second photo of the card under review, taken from a slightly different
  // angle. Kept only when it shows the same card.
  async function addSecondPhoto(source) {
    const review = state.review;
    show('review', 'Review');
    toast('Combining the two photos…', 8000);
    await new Promise(r => setTimeout(r, 30)); // let the message appear first
    if (state.review !== review) return;
    let problem = '';
    try {
      const found = findCardQuad(source);
      const straight = found && straightenCard(source, found.corners);
      if (!straight) problem = 'No card edges found in the second photo. Put the card on plain white paper and try again.';
      else {
        review.second = { straight, light: readLight(source, found.corners) };
        refinish();
        if (review.cards[review.crop].filled === null) problem = 'The second photo does not line up with the first. Take it from almost the same spot and try again.';
      }
    } catch (e) { problem = 'That photo could not be processed.'; }
    $('toast').hidden = true;
    if (!problem) return;
    if (review.second) { review.second = null; refinish(); }
    toast(problem, 6000);
  }

  function reviewCanvas() { return state.review.outputs[state.review.crop]; }

  function drawReview() {
    const { outputs, crop } = state.review;
    for (const b of document.querySelectorAll('[data-crop]')) b.setAttribute('aria-pressed', String(b.dataset.crop === crop));
    $('btn-crop-auto').disabled = !outputs.auto;
    $('btn-corner-ok').hidden = !state.review.unmarked;
    $('btn-confirm').disabled = crop === 'manual' && (state.review.unmarked || !outputs.manual);
    $('crop-note').textContent = crop === 'manual' ? (state.review.unmarked ? (state.review.guessed ? 'Is this your card? If the four handles sit on its corners, tap The corners are right. If not, drag them there.' : 'No clear card edge found. Drag the four handles onto the card’s corners, or tap Full frame to keep the whole photo.') : 'Cropped to your corners.')
      : crop === 'auto' ? 'Card found and straightened. If an edge is off, tap Corners.'
      : 'This is the whole photo, with everything around the card. Tap Corners to mark the card.';
    $('corner-editor').hidden = crop !== 'manual';
    const { cards, light, second } = state.review, entry = cards[crop];
    $('light-row').hidden = !(entry && entry.changed);
    for (const b of document.querySelectorAll('[data-light]')) b.setAttribute('aria-pressed', String(b.dataset.light === light));
    $('btn-second').hidden = !entry;
    $('btn-second').textContent = second ? 'Go back to one photo' : 'Remove glare with a second photo';
    const note = $('second-note');
    note.hidden = !(entry && second);
    if (entry && second) {
      note.textContent = entry.filled === null ? 'The second photo does not line up with this crop, so it is not used.'
        : entry.filled < 0.005 ? 'Two photos combined. The first one had no glare to fill in.'
        : 'Two photos combined. Glare in the first is filled in from the second.';
    }
    drawWarnings();
    if (reviewCanvas()) $('review-canvas').getContext('2d').drawImage(reviewCanvas(), 0, 0);
  }
  for (const b of document.querySelectorAll('[data-crop]')) {
    b.addEventListener('click', () => {
      if (!state.review || b.disabled) return;
      state.review.crop = b.dataset.crop;
      drawReview();
      if (b.dataset.crop === 'manual') openCornerEditor();
    });
  }

  // The photo's own warnings, then those for the crop on screen.
  function drawWarnings() {
    const { cards, crop } = state.review, entry = cards[crop];
    const warnings = [...state.review.warnings, ...(entry ? entry.warnings : [])];
    const warn = $('review-warn');
    if (warnings.length) {
      warn.replaceChildren();
      const h = document.createElement('strong'); h.textContent = 'Check the photo';
      warn.append(h);
      for (const w of warnings) { const p = document.createElement('p'); p.textContent = w; warn.append(p); }
      warn.hidden = false;
    } else warn.hidden = true;
  }
  for (const b of document.querySelectorAll('[data-light]')) {
    b.addEventListener('click', () => {
      if (!state.review || state.review.light === b.dataset.light) return;
      state.review.light = b.dataset.light;
      refinish();
    });
  }
  $('btn-second').addEventListener('click', () => {
    if (!state.review) return;
    if (state.review.second) { state.review.second = null; refinish(); return; }
    state.ocrJob++;
    openCamera();
  });

  function openReview() {
    drawReview();
    $('f-name').value = ''; $('f-type').value = ''; $('f-rules').value = ''; $('f-pt').value = '';
    show('review', 'Review');
    const { ocrCanvas, ocrCorner } = state.review;
    state.review.ocrCanvas = state.review.ocrCorner = null;
    readReviewText(ocrCanvas, ocrCorner);
    if (state.review.crop === 'manual') { openCornerEditor(); scrollToEditor(); }
  }

  // No card found: bring the whole photo with its handles on screen, below the
  // sticky title bar, and the note above it too where there is room.
  function scrollToEditor() {
    const bar = document.querySelector('.topbar').offsetHeight + 8;
    const note = $('crop-note').getBoundingClientRect(), stage = document.querySelector('.corner-stage').getBoundingClientRect();
    const half = handles[0].offsetHeight / 2; // a handle on the photo's edge sticks out this far
    const top = stage.bottom + half - note.top + bar <= window.innerHeight ? note.top : stage.top - half;
    window.scrollTo(0, window.scrollY + top - bar);
  }

  // Read the card text into the review fields. On a second reading, a field
  // still holding the first reading is replaced; anything the user typed stays.
  const REVIEW_FIELDS = { name: 'f-name', typeLine: 'f-type', rulesText: 'f-rules', pt: 'f-pt' };
  function readReviewText(ocrCanvas, ocrCorner) {
    const review = state.review;
    runOcr(ocrCanvas, ocrCorner, '', async parsed => {
      if (state.review !== review) return;
      const ids = Object.values(REVIEW_FIELDS);
      for (const id of ids) if (review.autoText[id] !== undefined && $(id).value === review.autoText[id]) $(id).value = '';
      const open = ids.filter(id => !$(id).value.trim()); // the rest holds what the user typed
      await fillFields(parsed, REVIEW_FIELDS);
      for (const id of ids) if (open.includes(id)) review.autoText[id] = $(id).value; else delete review.autoText[id];
    });
  }

  // ---------------------------------------------------------------------------
  // Corner editor (review screen): the photo with four handles the user can
  // drag or nudge with the arrow keys. What they mark is exactly what is used.
  // ---------------------------------------------------------------------------
  const EDIT_MAX = 2000, LOUPE = 3;
  const handles = [...document.querySelectorAll('.corner')]; // top left, top right, bottom right, bottom left

  // A working copy of the photo for the editor and where its handles start.
  function cornerSetup(source, found) {
    const iw = source.naturalWidth || source.width, ih = source.naturalHeight || source.height;
    const scale = Math.min(1, EDIT_MAX / Math.max(iw, ih));
    const w = Math.max(1, Math.round(iw * scale)), h = Math.max(1, Math.round(ih * scale));
    const photo = drawScaled(source, 0, 0, iw, ih, w, h);
    const clamp = (v, max) => Math.min(max, Math.max(0, v));
    let corners;
    if (found) corners = found.corners.map(([x, y]) => [clamp(x * scale, w), clamp(y * scale, h)]);
    else { // a centered card shape
      const ch = Math.min(h * 0.8, w * 0.8 * 88 / 63), cw = ch * 63 / 88, x = (w - cw) / 2, y = (h - ch) / 2;
      corners = [[x, y], [x + cw, y], [x + cw, y + ch], [x, y + ch]];
    }
    return { photo, corners };
  }

  function placeHandles() {
    const { photo, corners } = state.review.edit;
    handles.forEach((el, i) => { el.style.left = corners[i][0] / photo.width * 100 + '%'; el.style.top = corners[i][1] / photo.height * 100 + '%'; });
    $('corner-lines').setAttribute('viewBox', `0 0 ${photo.width} ${photo.height}`);
    $('corner-shape').setAttribute('points', corners.map(c => c.join(',')).join(' '));
  }

  // Magnified view of the spot under the finger, on the side away from it.
  function drawLoupe(i) {
    const loupe = $('corner-loupe'), { photo, corners } = state.review.edit;
    if (i === null) { loupe.hidden = true; return; }
    const [x, y] = corners[i], g = loupe.getContext('2d'), size = loupe.width;
    const view = $('corner-photo').getBoundingClientRect().width || photo.width;
    const span = size / LOUPE * (photo.width / view);
    g.clearRect(0, 0, size, size);
    g.drawImage(photo, x - span / 2, y - span / 2, span, span, 0, 0, size, size);
    g.strokeStyle = getComputedStyle(document.documentElement).getPropertyValue('--accent');
    g.lineWidth = 2;
    g.beginPath(); g.moveTo(size / 2, 0); g.lineTo(size / 2, size); g.moveTo(0, size / 2); g.lineTo(size, size / 2); g.stroke();
    loupe.classList.toggle('right', x < photo.width / 2);
    loupe.hidden = false;
  }

  function moveCorner(i, x, y) {
    const { photo, corners } = state.review.edit;
    corners[i] = [Math.min(photo.width, Math.max(0, x)), Math.min(photo.height, Math.max(0, y))];
    state.review.unmarked = false;
    placeHandles();
  }

  // Straighten from the current corners, redraw the preview, then read the text again.
  let cornerTimer;
  function applyCorners() {
    const review = state.review;
    if (!review) return;
    const card = straightenCard(review.edit.photo, review.edit.corners);
    $('corner-note').textContent = card ? 'Drag each handle onto a corner of the card.' : 'Those corners cross or are too close together. Drag them apart.';
    if (!card) { review.outputs.manual = null; delete review.cards.manual; $('btn-confirm').disabled = true; return; }
    review.cards.manual = { straight: card, light: readLight(review.edit.photo, review.edit.corners) };
    // The marked card alone decides: the table around it is neither glare nor blur.
    review.warnings = isBlurry(card) ? ['The image may be blurry. Hold the phone steady and retake it.'] : [];
    const finished = finishCard('manual');
    drawReview();
    clearTimeout(cornerTimer);
    cornerTimer = setTimeout(() => {
      if (state.review !== review || review.crop !== 'manual' || review.unmarked) return;
      readReviewText(prepareForOcr(finished), finished.height > finished.width ? prepareCorner(finished) : null);
    }, 900);
  }

  function openCornerEditor() {
    const { photo } = state.review.edit, view = $('corner-photo');
    if (view.width !== photo.width || view.height !== photo.height || !state.review.editorDrawn) {
      view.width = photo.width; view.height = photo.height;
      view.getContext('2d').drawImage(photo, 0, 0);
      view.parentElement.style.setProperty('--photo-ratio', photo.width / photo.height);
      state.review.editorDrawn = true;
    }
    placeHandles();
    if (!state.review.outputs.manual) applyCorners();
  }

  // Drop the review and every copy of the photo, the editor's canvases included.
  function endReview() {
    state.review = null;
    clearTimeout(cornerTimer);
    $('corner-photo').width = $('corner-photo').height = 0;
    const loupe = $('corner-loupe');
    loupe.getContext('2d').clearRect(0, 0, loupe.width, loupe.height);
    loupe.hidden = true;
  }

  handles.forEach((el, i) => {
    let grab = null;
    el.addEventListener('pointerdown', e => {
      if (!state.review) return;
      e.preventDefault(); el.focus();
      const box = $('corner-photo').getBoundingClientRect(), { photo, corners } = state.review.edit;
      const k = photo.width / box.width;
      grab = { k, x: corners[i][0] - e.clientX * k, y: corners[i][1] - e.clientY * k };
      el.setPointerCapture(e.pointerId);
      drawLoupe(i);
    });
    el.addEventListener('pointermove', e => {
      if (!grab || !state.review) return;
      moveCorner(i, grab.x + e.clientX * grab.k, grab.y + e.clientY * grab.k);
      drawLoupe(i);
    });
    const release = () => {
      if (!grab) return;
      grab = null;
      if (state.review) { drawLoupe(null); applyCorners(); }
    };
    el.addEventListener('pointerup', release);
    el.addEventListener('pointercancel', release);
    el.addEventListener('keydown', e => {
      const step = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
      if (!step || !state.review) return;
      e.preventDefault();
      const { photo, corners } = state.review.edit, size = photo.width * (e.shiftKey ? 0.01 : 0.002);
      moveCorner(i, corners[i][0] + step[0] * size, corners[i][1] + step[1] * size);
      applyCorners();
    });
  });

  // The starting corners already fit the card: accept them as they are.
  $('btn-corner-ok').addEventListener('click', () => {
    if (!state.review) return;
    state.review.unmarked = false;
    applyCorners();
  });

  // Swap opposite corners: the card comes out the other way up.
  $('btn-corner-flip').addEventListener('click', () => {
    if (!state.review) return;
    const c = state.review.edit.corners;
    state.review.edit.corners = [c[2], c[3], c[0], c[1]];
    placeHandles();
    applyCorners();
  });

  // Fill empty fields from OCR, preferring an earlier correction for that name.
  async function fillFields(parsed, ids) {
    const correction = parsed.name ? await repo.correctionFor(state.game, parsed.name) : null;
    for (const [key, id] of Object.entries(ids)) {
      if (!$(id).value.trim()) $(id).value = (correction && correction[key]) || parsed[key] || '';
    }
    if (correction) toast('Filled from your earlier correction.');
  }

  // OCR with progress into the status block whose ids start with `prefix`
  // ('' for review, 'cs-' for the copy steps). apply(parsed) fills the fields.
  async function runOcr(source, corner, prefix, apply) {
    const job = ++state.ocrJob;
    const status = $(prefix + 'ocr-status'), label = $(prefix + 'ocr-label'), pct = $(prefix + 'ocr-pct'), bar = $(prefix + 'ocr-bar');
    if (!source) return;
    status.hidden = false; label.textContent = ocr.worker ? 'Reading the card text…' : 'Loading the text recognizer (first time only)…';
    pct.textContent = ''; bar.style.width = '0%';
    const onProgress = m => {
      if (job !== state.ocrJob) return;
      if (m && m.status === 'recognizing text') {
        label.textContent = 'Reading the card text…';
        const p = Math.round((m.progress || 0) * 100);
        pct.textContent = p + '%'; bar.style.width = p + '%';
      } else if (m && m.status && m.status !== 'recognizing text') {
        bar.style.width = '15%';
      }
    };
    try {
      const parsed = await ocr.read(source, onProgress, corner);
      if (job !== state.ocrJob) return;
      bar.style.width = '100%'; pct.textContent = '';
      if (!parsed.name && !parsed.typeLine && !parsed.rulesText) {
        label.textContent = 'No text found. Type the card details below.';
        return;
      }
      await apply(parsed);
      label.textContent = 'Text read. Check it and fix anything that is off.';
    } catch (e) {
      if (job !== state.ocrJob) return;
      bar.style.width = '0%'; pct.textContent = '';
      label.textContent = 'Text recognition is not available right now. Type the card details below.';
    }
  }

  $('f-name').addEventListener('change', async () => {
    const name = $('f-name').value;
    if (!name.trim()) return;
    const correction = await repo.correctionFor(state.game, name);
    if (!correction) return;
    if (!$('f-type').value.trim()) $('f-type').value = correction.typeLine || '';
    if (!$('f-rules').value.trim()) $('f-rules').value = correction.rulesText || '';
    if (!$('f-pt').value.trim()) $('f-pt').value = correction.pt || '';
  });

  $('btn-retake').addEventListener('click', () => {
    state.ocrJob++;
    endReview();
    openCamera();
  });

  $('btn-confirm').addEventListener('click', async () => {
    if (!state.review) return;
    const btn = $('btn-confirm'); btn.disabled = true;
    state.ocrJob++;
    try {
      const pngBytes = await canvasToPngBytes(reviewCanvas());
      const name = $('f-name').value, typeLine = $('f-type').value, rulesText = $('f-rules').value, pt = $('f-pt').value;
      const record = await repo.save({ game: state.game, name, typeLine, rulesText, pt, pngBytes });
      await repo.saveCorrection(state.game, record.name, { name: record.name, typeLine: record.typeLine, rulesText: record.rulesText, pt: record.pt });
      endReview();
      toast(store.mode === 'memory' ? 'Saved for this visit only. This browser blocks storage.' : 'Saved.');
      openFinal(record);
    } catch (e) {
      toast('Could not save the card. ' + (e && e.message ? e.message : ''));
    } finally { btn.disabled = false; }
  });

  // Final
  async function openFinal(record) {
    state.current = record;
    try {
      const bytes = await repo.imageBytes(record);
      state.currentCanvas = await bytesToCanvas(bytes);
      await repo.touch(record);
    } catch (e) {
      toast('This card image could not be read.');
      return;
    }
    $('f-rotate').checked = prefs.get('direction', 'upright') === 'sideways'; // EZ Sign shows the 4.2" screen upright
    renderFinalImage();
    const meta = $('final-meta');
    meta.replaceChildren();
    const pairs = [['Name', record.name], ['Type', record.typeLine], ['P/T', record.pt], ['Game text', record.rulesText]];
    if (record.isCopy) pairs.push(['Copied by', record.sourceCardName || '—'], ['Copy of', record.copiedCardName]);
    pairs.push(['Saved', formatDate(record.createdAt)]);
    for (const [k, v] of pairs) {
      if (!v) continue;
      const dt = document.createElement('dt'); dt.textContent = k;
      const dd = document.createElement('dd'); dd.textContent = v;
      meta.append(dt, dd);
    }
    $('direction-ask').hidden = true;
    $('btn-share').hidden = !transfer.share.isAvailable();
    show('final', record.name);
  }

  function currentOutputCanvas() {
    return $('f-rotate').checked ? rotateCanvas(state.currentCanvas) : state.currentCanvas;
  }
  function currentFilename() {
    return `${safeName(state.current.name)}_card_display${$('f-rotate').checked ? '_400x300' : ''}.png`;
  }
  function renderFinalImage() {
    const img = $('final-img');
    img.classList.toggle('landscape', $('f-rotate').checked);
    img.src = currentOutputCanvas().toDataURL('image/png');
    $('direction-hint').textContent = $('f-rotate').checked
      ? 'For EZ Sign set to a screen that is wider than tall.'
      : 'For EZ Sign set to a screen that is taller than wide.';
  }
  function setDirection(sideways) {
    $('f-rotate').checked = sideways;
    prefs.set('direction', sideways ? 'sideways' : 'upright');
    renderFinalImage();
  }
  $('f-rotate').addEventListener('change', () => setDirection($('f-rotate').checked));

  // Before the very first export the user says which way the display is set, since
  // EZ Sign shrinks an image that comes in the wrong direction. After that the
  // checkbox remembers it. (The older 'rotate' preference is ignored on purpose:
  // it defaulted to the direction that shrinks.)
  let pendingSend = null;
  function sendChecked(adapter, button) {
    if (prefs.get('direction', null)) { sendWith(adapter, button); return; }
    pendingSend = [adapter, button];
    $('direction-ask').hidden = false;
    $('direction-ask').scrollIntoView({ block: 'center' });
    $('btn-upright').focus();
  }
  for (const [id, sideways] of [['btn-upright', false], ['btn-sideways', true]]) {
    $(id).addEventListener('click', () => {
      setDirection(sideways);
      $('direction-ask').hidden = true;
      if (pendingSend) sendWith(...pendingSend);
      pendingSend = null;
    });
  }

  async function sendWith(adapter, button) {
    button.disabled = true;
    try {
      const bytes = await canvasToPngBytes(currentOutputCanvas());
      await adapter.send(bytes, currentFilename());
      if (adapter.id === 'download') toast('Downloaded. Open the EZ Sign app and choose the image.');
    } catch (e) {
      if (e && e.name === 'AbortError') return;
      toast(adapter.id === 'share' ? 'Sharing did not work here. Use Download instead.' : 'Download did not start. Press and hold the image to save it.');
    } finally { button.disabled = false; }
  }
  $('btn-share').addEventListener('click', () => sendChecked(transfer.share, $('btn-share')));
  $('btn-download').addEventListener('click', () => sendChecked(transfer.download, $('btn-download')));

  $('btn-final-back').addEventListener('click', () => openLibrary(state.game));
  let deleteArmed = false;
  $('btn-delete').addEventListener('click', async () => {
    if (!deleteArmed) {
      deleteArmed = true; $('btn-delete').textContent = 'Tap again to delete';
      setTimeout(() => { deleteArmed = false; $('btn-delete').textContent = 'Delete card'; }, 4000);
      return;
    }
    deleteArmed = false; $('btn-delete').textContent = 'Delete card';
    await repo.remove(state.current.id);
    dropThumbs(state.current.id);
    toast('Deleted.');
    openLibrary(state.game);
  });

  // Copy card: 1) scan the copying card, 2) scan the card being copied, 3) review the merge.
  const COPY_STEPS = {
    1: { side: 'copier', title: 'Scan the copying card', hint: 'The card whose text makes it a copy of another card.' },
    2: { side: 'target', title: 'Scan the card being copied', hint: 'Its name, type line, game text and P/T are the starting point.' },
  };
  const blankCard = () => ({ name: '', typeLine: '', rulesText: '', pt: '' });
  const CS_FIELDS = { name: 'cs-name', typeLine: 'cs-type', rulesText: 'cs-rules', pt: 'cs-pt' };

  function readCopyStep() {
    const card = state.copy[COPY_STEPS[state.copy.step].side];
    for (const [key, id] of Object.entries(CS_FIELDS)) card[key] = $(id).value;
  }

  function openCopyStep(step) {
    state.copy.step = step;
    const { side, title, hint } = COPY_STEPS[step];
    const card = state.copy[side];
    $('cs-step').textContent = `Step ${step} of 3`;
    $('cs-title').textContent = title;
    $('cs-hint').textContent = hint;
    for (const [key, id] of Object.entries(CS_FIELDS)) $(id).value = card[key];
    $('cs-type-field').hidden = $('cs-pt-field').hidden = side === 'copier';
    $('btn-cs-scan').lastChild.textContent = card.name || card.rulesText ? ' Scan again' : ' Scan card';
    show('copystep', 'Copy card');
  }

  $('btn-copy').addEventListener('click', () => {
    state.copy = { step: 1, copier: blankCard(), target: blankCard(), scanning: false };
    $('cs-ocr-status').hidden = true;
    openCopyStep(1);
  });
  $('btn-cs-scan').addEventListener('click', () => {
    readCopyStep();
    state.copy.scanning = true;
    $('sheet').hidden = false; $('btn-sheet-continue').focus();
  });

  function copyScanned(source) {
    const copy = state.copy;
    copy.scanning = false;
    copy[COPY_STEPS[copy.step].side] = blankCard();
    openCopyStep(copy.step);
    let ocrSource, ocrCorner;
    try {
      const card = detectCard(source);
      ocrSource = prepareForOcr(card || source);
      ocrCorner = card && card.height > card.width ? prepareCorner(card) : null;
    } catch (e) { toast('That photo could not be processed.'); return; }
    const step = copy.step;
    runOcr(ocrSource, ocrCorner, 'cs-', parsed => {
      if (state.copy !== copy || copy.step !== step || state.screen !== 'copystep') return;
      return fillFields(parsed, CS_FIELDS);
    });
  }

  $('btn-cs-cancel').addEventListener('click', () => openLibrary(state.game));
  $('btn-cs-next').addEventListener('click', async () => {
    state.ocrJob++;
    readCopyStep();
    $('cs-ocr-status').hidden = true;
    if (state.copy.step === 1) { openCopyStep(2); return; }
    const { copier, target } = state.copy;
    const merged = mergeCopy(copier, target);
    $('c-title').value = merged.name; $('c-type').value = merged.typeLine;
    $('c-rules').value = merged.rulesText; $('c-pt').value = merged.pt;
    $('c-source').value = copier.name.trim(); $('c-target').value = target.name.trim();
    $('copy-notes').hidden = !merged.notes;
    show('copy', 'Copy card');
    renderCopyPreview();
  });

  function copyDraft() {
    return { title: $('c-title').value, typeLine: $('c-type').value, rulesText: $('c-rules').value, pt: $('c-pt').value, sourceCardName: $('c-source').value };
  }
  let copyTimer;
  function renderCopyPreview() {
    clearTimeout(copyTimer);
    copyTimer = setTimeout(() => {
      const c = buildTextCard(copyDraft());
      $('copy-canvas').getContext('2d').drawImage(c, 0, 0);
    }, 120);
  }
  for (const id of ['c-title', 'c-type', 'c-rules', 'c-pt', 'c-source']) $(id).addEventListener('input', renderCopyPreview);
  $('btn-copy-cancel').addEventListener('click', () => openLibrary(state.game));
  $('btn-copy-save').addEventListener('click', async () => {
    const btn = $('btn-copy-save'); btn.disabled = true;
    try {
      if (document.fonts && document.fonts.ready) await document.fonts.ready;
      const draft = copyDraft();
      const c = buildTextCard(draft);
      const pngBytes = await canvasToPngBytes(c);
      const record = await repo.save({
        game: state.game, name: draft.title || 'Copied card', typeLine: draft.typeLine, rulesText: draft.rulesText, pt: draft.pt,
        pngBytes, isCopy: true, sourceCardName: draft.sourceCardName.trim() || null, copiedCardName: $('c-target').value.trim() || null,
      });
      state.copy = null;
      toast('Saved.');
      openFinal(record);
    } catch (e) {
      toast('Could not save the copy card.');
    } finally { btn.disabled = false; }
  });

  // Settings
  $('btn-settings').addEventListener('click', async () => {
    state.history.push(state.screen);
    $('storage-status').textContent = { encrypted: 'Encrypted in this browser', plain: 'Stored in this browser', memory: 'Not available (this visit only)' }[store.mode];
    $('card-count').textContent = String((await repo.all()).length);
    $('ocr-state').textContent = { idle: 'Loads on first scan', loading: 'Loading', ready: 'Ready, on device', failed: 'Unavailable' }[ocr.state];
    $('offline-state').textContent = navigator.serviceWorker && navigator.serviceWorker.controller ? 'Ready to use offline' : 'Available after the first visit';
    $('app-version').textContent = APP_VERSION + ' web';
    $('btn-delete-all-confirm').hidden = true;
    show('settings', 'Settings');
  });
  $('btn-delete-all').addEventListener('click', () => { $('btn-delete-all-confirm').hidden = false; });
  $('btn-delete-all-confirm').addEventListener('click', async () => {
    await repo.clear();
    dropThumbs();
    $('card-count').textContent = '0';
    $('btn-delete-all-confirm').hidden = true;
    toast('All cards deleted.');
  });

  // Back
  $('btn-back').addEventListener('click', () => {
    switch (state.screen) {
      case 'library': show('home'); break;
      case 'camera':
        if (state.review) { show('review', 'Review'); drawReview(); } // the second photo was called off
        else if (state.copy && state.copy.scanning) { state.copy.scanning = false; openCopyStep(state.copy.step); }
        else openLibrary(state.game);
        break;
      case 'review': state.ocrJob++; endReview(); openLibrary(state.game); break;
      case 'copystep':
        state.ocrJob++;
        if (state.copy && state.copy.step === 2) { readCopyStep(); $('cs-ocr-status').hidden = true; openCopyStep(1); }
        else openLibrary(state.game);
        break;
      case 'copy': if (state.copy) openCopyStep(2); else openLibrary(state.game); break;
      case 'final': openLibrary(state.game); break;
      case 'settings': {
        const prev = state.history.pop() || 'home';
        if (prev === 'home') show('home');
        else if (prev === 'final' && state.current) openFinal(state.current);
        else if (state.game) openLibrary(state.game); else show('home');
        break;
      }
      default: show('home');
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && state.screen === 'camera') camera.stop();
    else if (!document.hidden && state.screen === 'camera' && !camera.stream) openCamera();
  });

  // Boot
  initStorage().then(() => { if (state.screen === 'library') renderLibrary(); });
  if ('serviceWorker' in navigator && location.protocol === 'https:') {
    window.addEventListener('load', () => { navigator.serviceWorker.register('sw.js').catch(() => {}); });
  }

  // Exposed for the verification script only.
  window.__cardDisplay = { checkLight, evenLight, isBlurry, mergeCards, readLight, INKS, cleanPaper, convertForPanel, buildTestPattern, measureInks, snapToPalette, buildTextCard, preparePhoto, prepareForOcr, prepareCorner, detectCard, straightenCard, findCardQuad, trimBorder, fitToCard, mergeCopy, mergeDraft, copyPatterns, exceptClause, inspectImage, parseOcrText, ocr, repo, store, transfer, prefs, thumbnailUrl, PALETTE, APP_VERSION };
})();
