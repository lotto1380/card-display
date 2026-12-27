# Card Display

Photograph a physical game card, turn it into a 300 × 400 four-color image, and
put it on a Santek EZ Sign e-paper display.

Two apps share one output contract:

| Folder    | What it is                                                           | Runs on                     |
|-----------|----------------------------------------------------------------------|-----------------------------|
| `web/`    | Web app (PWA). No build step. Deploys to GitHub Pages automatically. | Any phone browser, installable |
| `mobile/` | Flutter app, v0.3.0.                                                 | Android, iPhone (Mac needed to build iOS) |

Nothing in either app fetches, bundles, or links to card images or card text from
anywhere. The only images are the ones the user photographs. Text recognition
runs on the device.

## Output contract

- Portrait **300 × 400**, opaque RGB PNG.
- Only four exact colors: black `(0,0,0)`, white `(255,255,255)`, red `(255,0,0)`, yellow `(255,255,0)`.
- Photos: detect the card → straighten → trim black border → cover-fit 3:4 (fallback:
  center-crop) → resize → convert for the panel (levels, lift, sharpen, ink shares,
  then serpentine Floyd–Steinberg).
- Copy Card (text only): rendered, then every pixel snapped to the nearest palette color.
- Optional rotated export, 400 × 300, for a display that EZ Sign shows wider than tall.

Both apps' tests assert this contract on their outputs.

## Web app (`web/`)

Features: game pick (MTG / SWU / Other), live camera with a 3:4 alignment frame
(camera-app and photo-library fallbacks), auto-crop (find the card, straighten it,
trim a black border) with draggable corner handles, uneven light evened out, an optional
second photo that removes glare, glare, shadow and blur warnings, on-device OCR
(Tesseract.js, English, vendored so it works offline), editable name / type /
game text / P/T, correction memory keyed by card name, encrypted local library
(IndexedDB + AES-GCM, non-extractable key), search and recents, two-photo text-only
Copy Card, Send-to-app (Web Share) and Download export, upright by default with an
optional 90° turn (asked once, choice remembered), smooth library thumbnails, installable PWA with
offline support.

### Photo pipeline

`preparePhoto` in `pipeline.js` runs **detect → trim → fit → convert**. Between detecting
and trimming, `light.js` takes off glare where a black border shows how much there is, and evens out the light: it reads how the light falls from the surface
around the card (plain white paper works best), so the art itself is never touched by
mistake, and fills glare in from a second photo when the user adds one:

1. `findCardQuad` works on a ~480 px copy, lightly blurred. It fits the background as a
   flat color plane to the outer 5% of the photo, so uneven light does not read as a
   card, and tries several color distances from it, strict to loose, so a black-framed
   card still separates from a dark table. For each one it takes the largest connected
   shape, fits a straight line to each side and intersects them. The result counts as
   **sure** only if it is at least 12% of the frame, has a long/short ratio between
   1.22 and 1.62 and little skew, the shape's edge really runs along all four lines,
   and no text or box stands out just outside it (that would mean it is only part of a
   card). The largest sure result wins. Anything else is not cropped, only offered as
   a starting point for the corner handles. On a patterned table such as wood, where the
   color distances see no card, it looks for a black border instead: four long steps from a
   lighter surface to black, whatever the lamp light does. A tilted card is accepted when its
   four corners could be a real card seen by a phone, and part of an edge may be lost in
   shadow. `detectCard` then warps a sure result to a
   straight 900 × 1200 card, or 1200 × 900 for a landscape card (SWU leaders and bases).
2. `trimBorder` removes a solid dark frame (rows/columns ≥ 92% with luminance < 64),
   at most 7% per side, nothing if under 1.5% (borderless cards), and gives back a
   1.5% margin so art that bleeds into the frame is kept. A landscape card is then
   turned 90° counterclockwise, so it is upright on a landscape badge after the
   Rotate 90° export.
3. `fitToCard` crops the long axis to 3:4 by at most 4%; any remaining mismatch is
   letterboxed in white, never stretched.
4. Resize to 300 × 400. `cleanPaper` turns text boxes into pure paper and solid print and
   leaves the art alone. Then `convertForPanel`: stretch the photo's black and white
   points, lift dark art, sharpen lightness, split each pixel into shares of the
   panel's inks (ignoring faint color casts), and Floyd–Steinberg dither against the
   inks, every second row right to left. The Flutter app runs the same conversion;
   a shared fixture hash in both test suites keeps them equal.

The review screen has a **Crop: Auto / Full frame / Corners** control; Auto is the default
when a card was found. When none was, it opens on Corners and waits for the user to mark
the card or to pick Full frame. **Corners** shows the photo with four handles to drag onto the card's corners (or
nudge with the arrow keys; Shift moves further), with a magnifier while dragging. The
card is straightened from exactly those corners, without the border trim, and its text
is read again; fields you typed in are kept. The editor's copy of the photo stays in
memory only until the review ends (save, retake or back) and is never stored.
OCR reads the straightened card when there is one. Detection is written from
scratch (no OpenCV). The Flutter app still center-crops.

### Copy card from two photos

**Copy card** in the library is a three-step flow:

1. Scan the copying card (camera + sleeve sheet, OCR, editable name and game text).
2. Scan the card being copied (editable name, type line, game text, P/T).
3. Review: `mergeCopy(copier, target)` starts from the copied card and applies the
   copier's "copy of … except …" clause: added subtypes or card types, legendary
   added or removed, quoted abilities, keywords, +N/+N or +1/+1 counters (shown as
   "2/2 (+1/+1)"), a new name, a color. Anything it does not recognize is appended
   as "Except: …" so nothing is lost. Every field stays editable, with a live
   text-only preview.

Saved copies have `isCopy: true`, `sourceCardName` (the copier) and
`copiedCardName` (the target). Any card can carry `pt`, shown on the final screen
and in the bottom-right of a text card. OCR finds it from a `2/2` line anywhere, or
from a short last line where the slash was misread (`212` → `2/2`, `10110` →
`10/10`). When a card was detected, a second single-line pass reads the
bottom-right corner (bottom 12%, right 35%, 2×) and its P/T wins.
These are optional record fields, so the IndexedDB version is unchanged.

### Calibrate the display

`calibrate.html` is a standalone page, not linked from the app. It downloads a
test pattern, upright (300 × 400) or sideways (400 × 300), and measures the display's real red and yellow from a photo
of that pattern: tap the four corners of the screen area, starting at the small white
square and going clockwise. The result is an `INKS` line for `pipeline.js` (use the
same numbers for the Dart defaults, and update the fixture hash in both test suites).
Nothing is stored or uploaded.

### Run locally

```sh
cd web
npm install          # Playwright, for the tests and icons only
npm run serve        # http://localhost:8080
npm test             # headless Chromium: output contract, storage, OCR, UI flow
```

To try it on a phone, serve over HTTPS or use a tunnel; the camera and Web Share
APIs need a secure origin. `localhost` counts as secure on the same machine.

### Deploy

Push to `main`. `.github/workflows/pages.yml` publishes `web/` to GitHub Pages.
One-time setup in the repo: **Settings → Pages → Source: GitHub Actions**.

### Vendored files

`web/vendor/tesseract/` holds Tesseract.js 6.0.1 (`tesseract.min.js`,
`worker.min.js`) and the two LSTM cores from tesseract.js-core 6.0.0 (SIMD and
non-SIMD). `web/vendor/tessdata/eng.traineddata.gz` is the `4.0.0_best_int`
English model from `@tesseract.js-data/eng`. Licenses are alongside. The worker
is created with OEM 1 (LSTM only), which is why only the LSTM cores are shipped.

### Putting an image on the display

1. Final screen → **Send to EZ Sign app** (share sheet) or **Download PNG**. On a
   phone you can also press and hold the image and save it to Photos.
2. Open the Santek EZ Sign app and choose the image. Preview with **Pure Color**, not
   Dithering: the image is already converted.
3. Hold the phone on the display until it refreshes.

Direct NFC transfer from the browser is not possible: the display uses ISO-DEP
APDU transfer, Web NFC is NDEF-only, and iOS has no Web NFC. `transfer.nfc` in
`app.js` is the slot for a native adapter (Capacitor plugin around the Santek
SDK) later.

### Not possible on the web

- No equivalent of Android `FLAG_SECURE`; screenshots cannot be blocked.
- No NFC (see above).

## Mobile app (`mobile/`)

See `mobile/README.md`. Changes in this repo on top of the v0.2.0 drop:

- iOS Keychain key is `first_unlock_this_device`, so an iCloud backup of the
  encrypted images cannot be read on another device (`secure_card_store.dart`).
- `NSMicrophoneUsageDescription` added to `Info.plist` (the camera plugin links
  audio APIs; App Review requires the purpose string even with audio disabled).
- `setup_windows.ps1` also regenerates the iOS platform files when `ios/Runner`
  is missing, so a machine that ran v0.1.0 does not fail on the copy step.

These edits were made without a Flutter toolchain available; run the setup script
and `flutter analyze` before relying on them.
