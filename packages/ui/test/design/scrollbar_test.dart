import 'package:flutter/gestures.dart' show PointerDeviceKind;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/components.dart';

void main() {
  for (final high in [false, true]) {
    testWidgets(
      'a single thin overlay stays draggable without resizing text, high contrast $high',
      (t) async {
        final controller = RwScrollController();
        addTearDown(controller.dispose);
        final tokens = RwTokens(dark: high, highContrast: high);
        await t.pumpWidget(
          MaterialApp(
            theme: ThemeData(
              platform: TargetPlatform.windows,
              scrollbarTheme: rwScrollbarTheme(tokens),
            ),
            home: Center(
              child: SizedBox(
                width: 360,
                height: 300,
                child: ListView.builder(
                  controller: controller,
                  itemCount: 80,
                  itemExtent: 40,
                  itemBuilder: (context, index) => Text('row $index'),
                ),
              ),
            ),
          ),
        );
        final paint = find.byWidgetPredicate(
          (w) => w is CustomPaint && w.foregroundPainter is ScrollbarPainter,
        );
        expect(paint, findsOneWidget);
        final painter =
            t.widget<CustomPaint>(paint).foregroundPainter! as ScrollbarPainter;
        final startWidth = t.getSize(find.text('row 3')).width;
        final bar = t.getRect(paint);
        controller.jumpTo(80);
        await t.pump();
        await t.pump(const Duration(milliseconds: 310));
        expect(painter.thickness, high ? 4 : 3);
        expect(painter.fadeoutOpacityAnimation.value, greaterThan(0));
        final mouse = await t.createGesture(kind: PointerDeviceKind.mouse);
        await mouse.addPointer(location: bar.center);
        addTearDown(mouse.removePointer);
        final grip = Offset(bar.right - 4, bar.top + 20);
        await mouse.moveTo(grip);
        await t.pump();
        await t.pump(const Duration(milliseconds: 240));
        expect(painter.thickness, 5);
        expect(t.getSize(find.text('row 3')).width, startWidth);
        await mouse.down(grip);
        await mouse.moveBy(const Offset(0, 18));
        await t.pump();
        await mouse.moveBy(const Offset(0, 38));
        await t.pump();
        expect(controller.offset, greaterThan(100));
        await mouse.up();
        await mouse.moveTo(bar.center);
        await t.pumpAndSettle();
        await t.pump(const Duration(seconds: 2));
        await t.pumpAndSettle();
        expect(painter.fadeoutOpacityAnimation.value, 0);
        expect(t.takeException(), isNull);
      },
    );
  }
}
