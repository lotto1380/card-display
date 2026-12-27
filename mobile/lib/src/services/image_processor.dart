import 'dart:io';
import 'dart:math' as math;
import 'dart:typed_data';

import 'package:image/image.dart' as img;

class ImageQualityReport {
  const ImageQualityReport({
    required this.highlightRatio,
    required this.detailScore,
  });

  final double highlightRatio;
  final double detailScore;

  bool get hasGlare => highlightRatio > 0.035;
  bool get mayBeBlurry => detailScore < 12;

  List<String> get warnings => [
        if (hasGlare)
          'Strong glare detected. Remove the sleeve or change the camera angle.',
        if (mayBeBlurry)
          'The image may be blurry. Hold the phone steady and retake it.',
      ];
}

/// Levels, lift, sharpening and ink split constants. Same values as TUNE in
/// web/pipeline.js.
const double _blackCut = 0.08;
const double _whiteCut = 0.92;
const double _midtone = 0.40;
const double _minGamma = 0.70;
const double _sharpen = 1.6;
const double _local = 0.35;
const double _chromaFloor = 8;
const double _paperFloor = 32;
const double _saturation = 1.25;

/// Black, white, red, yellow. Same order as PALETTE in web/pipeline.js.
const List<List<int>> _palette = [
  [0, 0, 0],
  [255, 255, 255],
  [255, 0, 0],
  [255, 255, 0],
];

double _clamp(double v, double lo, double hi) =>
    math.min(hi, math.max(lo, v));

double _luma(num r, num g, num b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/// Two box passes, edges clamped.
Float64List _boxBlur2(Float64List src, int w, int h, int r) {
  final n = 2 * r + 1;
  var s = src;
  for (var pass = 0; pass < 2; pass++) {
    final t = Float64List(w * h);
    final o = Float64List(w * h);
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var a = 0.0;
        for (var k = -r; k <= r; k++) {
          a += s[y * w + math.min(w - 1, math.max(0, x + k))];
        }
        t[y * w + x] = a / n;
      }
    }
    for (var y = 0; y < h; y++) {
      for (var x = 0; x < w; x++) {
        var a = 0.0;
        for (var k = -r; k <= r; k++) {
          a += t[math.min(h - 1, math.max(0, y + k)) * w + x];
        }
        o[y * w + x] = a / n;
      }
    }
    s = o;
  }
  return s;
}

/// Photo conversion for the panel: RGBA bytes in, exact palette RGBA out, in
/// place. Must stay equivalent to convertForPanel in web/pipeline.js: same
/// constants, same order of operations, doubles throughout. The shared fixture
/// hash in both test suites pins the result.
///
/// [red] and [yellow] are the inks as the panel shows them, on a scale where
/// the panel's own black is 0 and its own white is 1. Pure values until
/// measured with web/calibrate.html.
Uint8List convertForPanel(
  Uint8List rgba,
  int width,
  int height, {
  List<double> red = const [1.0, 0.0, 0.0],
  List<double> yellow = const [1.0, 1.0, 0.0],
}) {
  final w = width;
  final h = height;
  final d = rgba;
  final n = w * h;

  // 1. Levels: stretch the photo's own black and white points to full range.
  final y0 = Uint8List(n);
  final hist = Uint32List(256);
  for (var i = 0, p = 0; i < n; i++, p += 4) {
    y0[i] = _luma(d[p], d[p + 1], d[p + 2]).round();
    hist[y0[i]]++;
  }
  int percentile(double f) {
    var c = 0;
    for (var v = 0; v < 256; v++) {
      c += hist[v];
      if (c >= f * n) return v;
    }
    return 255;
  }

  final lo = math.min(48, percentile(0.01));
  final hi = math.max(170, percentile(0.985));
  final level = Float64List(256);
  for (var v = 0; v < 256; v++) {
    level[v] = _clamp(
      ((v - lo) / (hi - lo) - _blackCut) / (_whiteCut - _blackCut),
      0.0,
      1.0,
    );
  }

  // 2. Lift: brighten dark art, judged by the median of pixels that are
  // neither solid black nor solid white.
  var total = 0;
  var seen = 0;
  var median = 0.5;
  for (var v = 0; v < 256; v++) {
    if (level[v] > 0.04 && level[v] < 0.98) total += hist[v];
  }
  for (var v = 0; v < 256 && total > 0; v++) {
    if (!(level[v] > 0.04 && level[v] < 0.98)) continue;
    seen += hist[v];
    if (seen * 2 >= total) {
      median = level[v];
      break;
    }
  }
  final gamma =
      _clamp(math.log(_midtone) / math.log(median), _minGamma, 1.0);
  final curve = Float64List(256);
  for (var v = 0; v < 256; v++) {
    curve[v] = (math.pow(level[v], gamma) * 65280).round() / 256;
  }

  // 3. Sharpen lightness at the panel's own pixel size.
  final tone = Float64List(n);
  for (var i = 0; i < n; i++) {
    tone[i] = curve[y0[i]];
  }
  final fine = _boxBlur2(tone, w, h, 1);
  final wide = _boxBlur2(tone, w, h, 10);

  // 4. Split every pixel into ink shares (white, red, yellow; the rest is
  // black), so the dither never chases a color the panel cannot make.
  final R = red;
  final Y = yellow;
  final lumR = _luma(R[0], R[1], R[2]);
  final lumY = _luma(Y[0], Y[1], Y[2]);
  // Solve t = white·(1,1,1) + red·R + yellow·Y (inverse of the 3×3 ink matrix).
  final det = (R[1] * Y[2] - R[2] * Y[1]) -
      (R[0] * Y[2] - R[2] * Y[0]) +
      (R[0] * Y[1] - R[1] * Y[0]);
  final er = Float64List(n);
  final eg = Float64List(n);
  final eb = Float64List(n);
  for (var i = 0, p = 0; i < n; i++, p += 4) {
    final s = _clamp(
      tone[i] + _sharpen * (tone[i] - fine[i]) + _local * (tone[i] - wide[i]),
      0.0,
      255.0,
    );
    final y = _luma(d[p], d[p + 1], d[p + 2]);
    final cr = d[p] - y;
    final cg = d[p + 1] - y;
    final cb = d[p + 2] - y;
    final m = math.max(math.max(cr.abs(), cg.abs()), cb.abs());
    final floor = _chromaFloor +
        (_paperFloor - _chromaFloor) * _clamp((s - 200) / 55, 0.0, 1.0);
    final k = m <= floor
        ? 0.0
        : ((m - floor) / m) *
            _saturation *
            _clamp((s + 20) / (y + 20), 0.6, 2.0);
    final r = _clamp(s + cr * k, 0.0, 255.0) / 255;
    final g = _clamp(s + cg * k, 0.0, 255.0) / 255;
    final b = _clamp(s + cb * k, 0.0, 255.0) / 255;
    var ww = (r * (R[1] * Y[2] - R[2] * Y[1]) -
            g * (R[0] * Y[2] - R[2] * Y[0]) +
            b * (R[0] * Y[1] - R[1] * Y[0])) /
        det;
    var wr = ((g * Y[2] - b * Y[1]) -
            (r * Y[2] - b * Y[0]) +
            (r * Y[1] - g * Y[0])) /
        det;
    var wy = ((R[1] * b - R[2] * g) -
            (R[0] * b - R[2] * r) +
            (R[0] * g - R[1] * r)) /
        det;
    ww = math.max(0.0, ww);
    wr = math.max(0.0, wr);
    wy = math.max(0.0, wy);
    // Dropping an impossible ink changes lightness; put it back.
    final want = _luma(r, g, b);
    final got = ww + wr * lumR + wy * lumY;
    if (got > 1e-9) {
      final f = want / got;
      ww *= f;
      wr *= f;
      wy *= f;
    }
    final sum = ww + wr + wy;
    if (sum > 1) {
      // Brighter than these inks can be: mix in white.
      ww /= sum;
      wr /= sum;
      wy /= sum;
      final have = ww + wr * lumR + wy * lumY;
      final q =
          _clamp((want - have) / math.max(1e-9, 1 - have), 0.0, 1.0);
      ww += (1 - ww) * q;
      wr *= 1 - q;
      wy *= 1 - q;
    }
    er[i] = ww + wr * R[0] + wy * Y[0];
    eg[i] = ww + wr * R[1] + wy * Y[1];
    eb[i] = ww + wr * R[2] + wy * Y[2];
  }

  // 5. Floyd–Steinberg against the inks, every second row right to left.
  final ink = <List<double>>[
    const [0.0, 0.0, 0.0],
    const [1.0, 1.0, 1.0],
    R,
    Y,
  ]; // same order as _palette
  for (var y = 0; y < h; y++) {
    final dir = y.isOdd ? -1 : 1;
    for (var step = 0; step < w; step++) {
      final x = dir == 1 ? step : w - 1 - step;
      final i = y * w + x;
      var best = 0;
      var bestDistance = double.infinity;
      for (var j = 0; j < 4; j++) {
        final dr = er[i] - ink[j][0];
        final dg = eg[i] - ink[j][1];
        final db = eb[i] - ink[j][2];
        final distance = 0.30 * dr * dr + 0.59 * dg * dg + 0.11 * db * db;
        if (distance < bestDistance) {
          bestDistance = distance;
          best = j;
        }
      }
      final dr = er[i] - ink[best][0];
      final dg = eg[i] - ink[best][1];
      final db = eb[i] - ink[best][2];
      void spread(int sx, int sy, double f) {
        if (sx < 0 || sx >= w || sy >= h) return;
        final k = sy * w + sx;
        er[k] += dr * f;
        eg[k] += dg * f;
        eb[k] += db * f;
      }

      spread(x + dir, y, 7 / 16);
      spread(x - dir, y + 1, 3 / 16);
      spread(x, y + 1, 5 / 16);
      spread(x + dir, y + 1, 1 / 16);
      final c = _palette[best];
      final p = i * 4;
      d[p] = c[0];
      d[p + 1] = c[1];
      d[p + 2] = c[2];
      d[p + 3] = 255;
    }
  }
  return rgba;
}

class ImageProcessor {
  static const outputWidth = 300;
  static const outputHeight = 400;

  Future<ImageQualityReport> inspectFile(String path) async {
    final source = img.decodeImage(await File(path).readAsBytes());
    if (source == null) throw const FormatException('The photo could not be read.');
    final image = img.copyResize(
      img.bakeOrientation(source),
      width: 240,
      interpolation: img.Interpolation.average,
    );
    var highlights = 0;
    var samples = 0;
    var detailTotal = 0.0;
    for (var y = 1; y < image.height - 1; y += 2) {
      for (var x = 1; x < image.width - 1; x += 2) {
        final pixel = image.getPixel(x, y);
        final luminance = _luminance(pixel.r, pixel.g, pixel.b);
        if (pixel.r > 245 && pixel.g > 245 && pixel.b > 245) highlights++;
        final next = image.getPixel(x + 1, y);
        detailTotal += (luminance - _luminance(next.r, next.g, next.b)).abs();
        samples++;
      }
    }
    return ImageQualityReport(
      highlightRatio: samples == 0 ? 0 : highlights / samples,
      detailScore: samples == 0 ? 0 : detailTotal / samples,
    );
  }

  Future<Uint8List> preparePhoto(String path) async {
    final source = img.decodeImage(await File(path).readAsBytes());
    if (source == null) throw const FormatException('The photo could not be read.');
    final oriented = img.bakeOrientation(source);
    final cropped = _centerCrop(oriented, 3 / 4);
    final resized = img.copyResize(
      cropped,
      width: outputWidth,
      height: outputHeight,
      interpolation: img.Interpolation.average,
    );
    return Uint8List.fromList(img.encodePng(_convertPhoto(resized)));
  }

  Uint8List buildTextOnlyCard({
    required String title,
    required String typeLine,
    required String rulesText,
    String? sourceCardName,
  }) {
    final canvas = img.Image(
      width: outputWidth,
      height: outputHeight,
      numChannels: 3,
      backgroundColor: img.ColorRgb8(255, 255, 255),
    );
    final black = img.ColorRgb8(0, 0, 0);
    final red = img.ColorRgb8(255, 0, 0);
    final yellow = img.ColorRgb8(255, 255, 0);
    img.fillRect(canvas, x1: 0, y1: 0, x2: 299, y2: 46, color: yellow);
    img.fillRect(canvas, x1: 0, y1: 47, x2: 299, y2: 51, color: red);
    img.drawRect(canvas, x1: 1, y1: 1, x2: 298, y2: 398, color: black, thickness: 3);
    img.drawString(
      canvas,
      _ellipsize(title, 25),
      font: img.arial24,
      x: 10,
      y: 10,
      color: black,
    );
    var y = 62;
    if (sourceCardName != null && sourceCardName.trim().isNotEmpty) {
      img.drawString(
        canvas,
        'Copied by: ${_ellipsize(sourceCardName, 31)}',
        font: img.arial14,
        x: 10,
        y: y,
        color: red,
      );
      y += 23;
    }
    for (final line in _wrap(typeLine, 38)) {
      img.drawString(canvas, line, font: img.arial14, x: 10, y: y, color: black);
      y += 18;
    }
    y += 7;
    img.drawLine(canvas, x1: 10, y1: y, x2: 289, y2: y, color: black, thickness: 2);
    y += 10;
    for (final line in _wrap(rulesText, 39)) {
      if (y > 376) break;
      img.drawString(canvas, line, font: img.arial14, x: 10, y: y, color: black);
      y += 18;
    }
    return Uint8List.fromList(img.encodePng(canvas));
  }

  img.Image _centerCrop(img.Image source, double targetRatio) {
    final sourceRatio = source.width / source.height;
    if (sourceRatio > targetRatio) {
      final width = (source.height * targetRatio).round();
      return img.copyCrop(
        source,
        x: (source.width - width) ~/ 2,
        y: 0,
        width: width,
        height: source.height,
      );
    }
    final height = (source.width / targetRatio).round();
    return img.copyCrop(
      source,
      x: 0,
      y: (source.height - height) ~/ 2,
      width: source.width,
      height: height,
    );
  }

  /// Runs [convertForPanel] on a resized photo and returns an opaque RGB image.
  img.Image _convertPhoto(img.Image source) {
    final width = source.width;
    final height = source.height;
    final rgba = Uint8List(width * height * 4);
    for (var y = 0, p = 0; y < height; y++) {
      for (var x = 0; x < width; x++, p += 4) {
        final pixel = source.getPixel(x, y);
        rgba[p] = pixel.r.toInt();
        rgba[p + 1] = pixel.g.toInt();
        rgba[p + 2] = pixel.b.toInt();
        rgba[p + 3] = 255;
      }
    }
    convertForPanel(rgba, width, height);
    final output = img.Image(width: width, height: height, numChannels: 3);
    for (var y = 0, p = 0; y < height; y++) {
      for (var x = 0; x < width; x++, p += 4) {
        output.setPixelRgb(x, y, rgba[p], rgba[p + 1], rgba[p + 2]);
      }
    }
    return output;
  }

  static double _luminance(num r, num g, num b) =>
      0.2126 * r + 0.7152 * g + 0.0722 * b;

  static String _ellipsize(String value, int max) {
    final clean = value.trim();
    if (clean.length <= max) return clean;
    return '${clean.substring(0, max - 1)}…';
  }

  static List<String> _wrap(String value, int maxCharacters) {
    final output = <String>[];
    for (final paragraph in value.replaceAll('\r', '').split('\n')) {
      final words = paragraph.trim().split(RegExp(r'\s+'));
      var line = '';
      for (final word in words) {
        if (word.isEmpty) continue;
        final candidate = line.isEmpty ? word : '$line $word';
        if (candidate.length <= maxCharacters) {
          line = candidate;
        } else {
          if (line.isNotEmpty) output.add(line);
          line = word;
        }
      }
      if (line.isNotEmpty) output.add(line);
      if (paragraph.trim().isEmpty) output.add('');
    }
    return output;
  }
}
