import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/panel_motion.dart';

void main() {
  testWidgets('sidebar hands off input immediately and reverses in place', (
    t,
  ) async {
    final node = FocusNode();
    addTearDown(node.dispose);
    var builds = 0, layouts = 0, taps = 0;
    final content = Builder(
      builder: (_) {
        builds++;
        return LayoutBuilder(
          builder: (_, box) {
            layouts++;
            return Focus(
              focusNode: node,
              child: GestureDetector(
                behavior: HitTestBehavior.opaque,
                onTap: () => taps++,
                child: const SizedBox.expand(),
              ),
            );
          },
        );
      },
    );
    Future<void> show(
      bool shown, {
      bool reduced = false,
      bool compact = false,
    }) => t.pumpWidget(
      MediaQuery(
        data: MediaQueryData(disableAnimations: reduced),
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: Align(
            alignment: Alignment.topLeft,
            child: SizedBox(
              width: 320,
              height: 460,
              child: SidePanel(shown: shown, compact: compact, child: content),
            ),
          ),
        ),
      ),
    );
    final panel = find.byWidget(content);
    double offset() => t.getTopLeft(panel).dx;
    await show(true);
    node.requestFocus();
    await t.pump();
    expect(node.hasFocus, isTrue);
    expect(offset(), 0);
    await show(false);
    await t.pump(const Duration(milliseconds: 16));
    expect(node.hasFocus, isFalse);
    final before = offset();
    expect(before, inExclusiveRange(-320, 0));
    await t.tapAt(const Offset(1, 1));
    expect(taps, 0);
    await show(true);
    expect(offset(), closeTo(before, .01));
    await t.pump(const Duration(milliseconds: 16));
    expect(offset(), greaterThan(before));
    expect(builds, 1);
    expect(layouts, 1);
    await t.pumpAndSettle();
    expect(offset(), 0);
    await t.tapAt(const Offset(1, 1));
    expect(taps, 1);

    await show(false);
    await t.pump(const Duration(milliseconds: 16));
    await show(false, reduced: true);
    expect(panel, findsNothing);
    await show(true, reduced: true);
    expect(offset(), 0);
    await show(false, compact: true);
    expect(panel, findsNothing);
    await t.pump();
    expect(t.binding.transientCallbackCount, 0);
  });
}
