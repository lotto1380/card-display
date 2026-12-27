import 'dart:typed_data';

import 'package:card_display/src/services/image_processor.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:image/image.dart' as img;

void main() {
  test('text-only output has exact device size and four-color palette', () {
    final bytes = ImageProcessor().buildTextOnlyCard(
      title: 'Copied Card',
      typeLine: 'Creature — Test',
      rulesText: 'This is editable game text.',
      sourceCardName: 'Copy Source',
    );
    final output = img.decodePng(bytes)!;

    expect(output.width, 300);
    expect(output.height, 400);
    for (final pixel in output) {
      final color = (pixel.r.toInt(), pixel.g.toInt(), pixel.b.toInt());
      expect(
        const {
          (0, 0, 0),
          (255, 255, 255),
          (255, 0, 0),
          (255, 255, 0),
        }.contains(color),
        isTrue,
      );
    }
  });

  // Same input and hash as the shared fixture in web/test/verify.mjs.
  test('panel conversion matches the shared fixture', () {
    const w = 120;
    const h = 160;
    final d = Uint8List(w * h * 4);
    for (var y = 0, p = 0; y < h; y++) {
      for (var x = 0; x < w; x++, p += 4) {
        var r = (x * 255 ~/ (w - 1)) >> 1;
        var g = (y * 255 ~/ (h - 1)) >> 1;
        var b = (((x ^ y) * 5) % 256) >> 1;
        if (y >= 100 && y < 140 && x >= 10 && x < 110) {
          final s = (x * 3 + y * 5) % 11 < 3;
          r = s ? 30 : 236;
          g = s ? 26 : 228;
          b = s ? 24 : 210;
        }
        d[p] = r;
        d[p + 1] = g;
        d[p + 2] = b;
        d[p + 3] = 255;
      }
    }

    convertForPanel(d, w, h);

    var hash = 2166136261;
    for (var p = 0; p < d.length; p += 4) {
      final ink = d[p] == 0
          ? 0
          : d[p + 1] == 0
              ? 2
              : d[p + 2] == 0
                  ? 3
                  : 1;
      hash = ((hash ^ ink) * 16777619) & 0xFFFFFFFF;
    }
    expect(hash, 2290165458);
  });
}
