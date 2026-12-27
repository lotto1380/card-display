# Card Display — guidance for Claude Code

Photograph a physical game card, turn it into a 300 × 400 four-color image, and
put it on a Santek EZ Sign e-paper display. Two apps, one output contract.

## Hard rules (legal posture — never deviate)

- The apps never fetch, bundle, embed, search for, or link to card images or
  card text from any source. No Scryfall, no SWUDB, no web search, no sample
  cards, no card-name presets, no example images in the repo. The only images
  are the ones the user photographs or uploads in the moment.
- No network calls except the app's own static assets and Google Fonts. Nothing
  the user captures leaves the device. OCR runs on the device.
- Marketing/compat wording: the apps may say they work with MTG and SWU cards
  (nominative use) but never use publisher logos, art, or card-specific features.
- Keep the copy "Your cards stay on this device unless you export one."

## Output contract (both apps' tests assert this)

- Portrait 300 × 400, opaque RGB PNG.
- Only four exact colors: (0,0,0), (255,255,255), (255,0,0), (255,255,0).
- Photos: detect the card → straighten → take off glare and even out the light (web only) → trim black border → cover-fit 3:4
  (fallback: center-crop) → resize → `cleanPaper` (web only) → `convertForPanel`: levels (the photo's own
  black and white points) → lift dark art → sharpen lightness → split each pixel
  into ink shares (white, red, yellow, rest black) → serpentine Floyd–Steinberg
  against the inks (weights 7/16, 3/16, 5/16, 1/16; nearest ink by 0.30/0.59/0.11
  weighted squared distance; every second row right to left). Constants are in
  `TUNE`; do not retune them casually.
- Copy Card (text only): rendered, then every pixel snapped to nearest palette color.
- Images go out upright, 300 × 400, by default. Optional rotated export 400 × 300 for a display
  that EZ Sign shows wider than tall. The direction must match EZ Sign: it shrinks the other one.
- `convertForPanel` in `web/pipeline.js` and in
  `mobile/lib/src/services/image_processor.dart` must stay equivalent: same
  constants, same order of operations, doubles throughout. Both test suites pin
  it with the same fixture and hash. Change one, change both.

## Layout

- `web/` — the web app. Vanilla HTML/CSS/JS, no build step, no framework.
  `index.html`, `styles.css`, five plain scripts loaded in this order (no
  bundler, no modules, each an IIFE that sets one namespace on `window`):
  `pipeline.js` (`CDPipeline`: panel conversion, detect, trim, fit, OCR image
  prep, text card, calibration), `light.js` (`CDLight`: even light, second photo, light and
  blur warnings), `ocr.js` (`CDOcr`: Tesseract wrapper, `parseOcrText`, `mergeCopy`),
  `storage.js` (`CDStorage`: IndexedDB, crypto, `repo`), `app.js` (UI only),
  then `sw.js`, `manifest.webmanifest`,
  `vendor/` (Tesseract.js 6.0.1 + LSTM cores + English model, vendored so OCR
  works offline), `test/verify.mjs` (Playwright, headless Chromium).
- `web/calibrate.html` — standalone calibration page, not linked from the app. Loads
  `pipeline.js` only, stores nothing.
- `mobile/` — Flutter app v0.3.0 (Android + iOS). See `mobile/README.md`.
- `.github/workflows/pages.yml` — deploys `web/` to GitHub Pages on push to `main`.

## Commands

```sh
cd web && npm install && npm test      # 122 checks: contract, auto-crop, crop safety, tilt, glare, text boxes, corner editor, panel conversion, calibration, light and second photo, storage, OCR parse + P/T, copy merge, live OCR, UI flows
cd web && npm run serve                 # http://localhost:8080
cd web && npm run icons                 # regenerate icons/ with headless Chromium
```

`npm test` must pass before any push. If Playwright's Chromium is missing:
`npx playwright install chromium`.

## Web app conventions

- Photo pipeline: `detectCard` → `trimBorder` → `fitToCard` → resize + `convertForPanel`, with
  the center crop as the review screen's "Full frame" option. The
  detector is from scratch (no OpenCV); its thresholds are in `DETECT` / `TRIM`, tested
  as a set: do not retune them casually.
- `findCardQuad` fits the background as a color plane per channel (`fitBackground`), then
  tries color steps from strict to loose, so a black frame still separates from a dark
  table. For each step it fits one straight line per side of the largest blob
  (`blobQuad`) and checks size, shape and that the blob's edge really runs along each
  line (`gradeQuad`), and that nothing else stands out just outside (`strayShare`). The
  largest shape that passes is returned with `sure: true`. When no color step gives a sure
  card (a patterned table such as wood hides it), `findFrameQuad` looks for a black border:
  four long straight steps from lighter outside to nearly black inside, with a band of black
  behind each and the table's own hue and grain beside it. Steps are ratios, so lamp light and
  shadows do not matter; its thresholds are in `FRAME`, tested as a set too. A tilted card passes
  only when `offCard` says its four corners could be a real 63 × 88 mm card seen by a phone
  (`TILT`). Parts of a side lost in deep shadow count neither way, one side may be washed out
  when the other three and the shape are very good, and `cutsAcross` rejects a line inside the
  card, where the border carries on past the corners. `sure: false` is only a
  starting point for the corner handles, never a crop: `detectCard` returns null for it.
- With no sure card the review opens on Corners, never on Full frame: `state.review.unmarked`
  keeps Confirm disabled until the user moves a handle, accepts the corners, or picks Full frame.
  `scrollToEditor` then brings the photo and its four handles on screen. `.corner-stage` limits
  the photo's height so the note and The corners are right fit on a 390 × 664 screen too.
- Corners editor (review screen, `data-crop="manual"`): four handles, dragged or nudged
  with the arrow keys; `straightenCard` warps from them. A manual crop skips the border
  trim (`preparePhoto` `trim: false`): what the user marks is exactly what is used. The
  editor's copy of the photo lives in memory only until the review ends; every exit
  from the review must go through `endReview()`, which drops it and clears the canvases.
- Light (`light.js`), on the straightened card, before trim and conversion: `readLight` reads
  how the light falls from the surface AROUND the card, never from the card, so dark or
  bright art cannot be mistaken for light. It returns null when the surface cannot tell (too
  little, too dark, patterned). `evenLight` returns the same canvas when the light is already
  even. On near-white paper it also removes the light's color cast. First it calls `liftVeil`:
  glare lays a white veil over the print, and a black border, which should read black, shows how
  much there is all the way around (`VEIL`). Cards without a black border are left alone. `mergeCards` lines a second
  photo up with the first and takes it only where the first is brighter, since glare only adds
  light; it returns null for a different card. `checkLight` and `isBlurry` make the warnings.
  Thresholds are in `LIGHT` / `PAIR`, tested as a set: do not retune them casually.
- `cleanPaper` works on the 300 × 400 copy just before `convertForPanel`: wide, even, pale
  boxes with straight, framed edges and print in them become pure paper and solid print, so no
  stray dots and no broken strokes. Art, tinted boxes, and cards where no box is found are left
  exactly as they are. Its thresholds are in `PAPER`, tested as a set. It sits outside
  `convertForPanel` on purpose: the shared fixture and its hash do not change.
- In the review, `state.review.cards[crop]` holds each crop's straightened card and its light;
  `finishCard` redoes light → second photo → output for one crop. The second photo lives in
  `state.review` only, so `endReview()` drops it. `processSource` treats a photo taken while a
  review is open as the second photo.
- Landscape cards warp to 1200×900, trim, then turn counterclockwise to portrait.
  Only the web app does this; mobile still center-crops.
- Copy Card is two scans plus a review (`copystep` screen for steps 1–2, `copy` for
  step 3). `mergeCopy` applies the except clause through `copyPatterns`, one small
  function per pattern, each unit-tested; unrecognized text goes to `notes`.
- Card records carry optional `pt` and `copiedCardName` (0.4.0). Optional fields
  need no IDB version bump; changing the shape of existing fields does.
- Library thumbnails are 96×128, smoothly downscaled and cached per record id for
  the session (not pixelated); the final preview stays pixelated, as on the badge.
  Rotate 90° defaults to off (EZ Sign shows the 4.2" screen upright). The first export asks
  which way the display is set; the answer is remembered in localStorage
  (`card_display.direction`). The older `card_display.rotate` is ignored on purpose.
- Sections inside each script are marked with banner comments. A new script must
  be added to `index.html` (in dependency order) and to `SHELL` in `sw.js`.
  `app.js` reads other scripts only through their namespaces, destructured at
  its top.
- Screens are `<section id="screen-*">` toggled with the `hidden` attribute via
  `show()`. New screens: add the id to the `screens` array.
- Export goes through the `transfer` adapters (`share`, `download`). `transfer.nfc`
  is the slot for a native Santek SDK adapter (Capacitor plugin) later; do not
  attempt Web NFC — the display needs ISO-DEP APDU and iOS has no Web NFC.
- Storage: IndexedDB `card_display` v1 (stores `cards`, `corrections`, `keys`).
  Images are AES-GCM encrypted with a non-extractable CryptoKey kept in IDB.
  Payload: version byte (1 = encrypted, 0 = plain) + 12-byte nonce + ciphertext.
  Bump the IDB version and write a migration if the record shape changes.
- `window.__cardDisplay` exposes internals for `test/verify.mjs` only.
- Every color is a CSS token on `:root`; dark theme is a token override. No
  literal colors in component rules except the four palette swatches.
- Confirmations are in-page (two-tap buttons), never `alert`/`confirm`.

## Calibration

`INKS` holds red and yellow as the panel shows them, on a scale where the panel's
own black is 0 and its own white is 1. It stays at the pure values until measured:

Two photos of the display (2026-12-27) both gave about red [0.32, 0, 0] and yellow
[1.3, 0.6, 0], but with those values test cards were not rendered better overall, so the
pure values stay.

1. Open `calibrate.html`, download the test pattern in the direction EZ Sign shows the
   screen, and send it with EZ Sign in Pure Color mode. The red frame must show on all four
   sides (the rim hides 2 or 3 pixels) and the striped row must look even. Blank bands mean
   the wrong direction, broken lines mean EZ Sign resized it.
2. Photograph the display in bright, even light. Choose the photo on the page and tap
   the four corners of the screen area, from the white square, clockwise.
3. Copy the `const INKS = …` line into `web/pipeline.js`, and the same numbers into the
   `red` / `yellow` defaults of the Dart `convertForPanel`. The fixture hash changes
   with them: update it in both test suites.

## Mobile notes

- No Flutter toolchain was available when the three post-v0.2.0 fixes were made
  (Keychain `first_unlock_this_device`, `NSMicrophoneUsageDescription`, Windows
  script iOS guard). Run `setup_windows.ps1` / `setup_macos.sh` and
  `flutter analyze` before trusting them.
- The Dart `convertForPanel` port (0.3.0) was also written without a Flutter
  toolchain. Run `flutter analyze` and `flutter test` before trusting it.
- Android: `FLAG_SECURE` on every screen. iOS: privacy cover only (no screenshot block).

## Known gaps

- Web: no screenshot blocking; no NFC (hand the PNG to the Santek app via share/download).
- Both: direct NFC transfer waits on the Santek SDK (iOS/Android, BMP input at
  the panel's pixel size; the app does resize + dither).

## Git

- Commit small, with a one-line summary and a short body. Do not rewrite history on `main`.
- History was squashed once on 2026-10-19 to remove test fixture text; do not rewrite history again.
