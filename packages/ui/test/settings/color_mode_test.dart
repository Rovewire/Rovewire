import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/settings/settings.dart';
import 'support.dart';

void main() {
  testWidgets(
    'all three active areas fill the actual settings track at the narrow-stack boundary',
    (t) async {
      final h = Harness();
      await resize(t, width: 489, height: 611);
      await h.show(t, page: 'appearance');
      final bar = find.byType(ColorModeControl);
      final options = find.descendant(of: bar, matching: find.byType(RwAction));
      expect(options, findsNWidgets(3));
      final rects = List.generate(3, (i) => t.getRect(options.at(i)));
      expect(rects.last.right, closeTo(t.getRect(bar).right - 4, .1));
      expect(rects[0].width, closeTo(rects[1].width, .1));
      expect(rects[2].width, closeTo(rects[1].width, .1));
      await t.ensureVisible(bar);
      await t.pumpAndSettle();
      final end = t.getRect(bar);
      await t.tapAt(Offset(end.right - 12, end.center.dy));
      await t.pumpAndSettle();
      expect(h.prefs['mode'], 'dark');
      expect(t.takeException(), isNull);
    },
  );
}
