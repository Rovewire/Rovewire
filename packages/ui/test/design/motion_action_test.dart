import 'dart:ui' show PointerDeviceKind;
import 'package:flutter/gestures.dart' show kPressTimeout;
import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/components.dart';

const _block = Key('surface');
final _action = find.byType(RwAction);
final _ink = find.descendant(
  of: find.byType(InkWell),
  matching: find.byWidgetPredicate(
    (w) => w is CustomPaint && w.foregroundPainter != null,
  ),
);

Widget _view({
  VoidCallback? activate,
  bool reduced = false,
  bool system = false,
  bool visible = true,
  bool ripple = true,
  double width = 120,
  FocusNode? focus,
  Color? ink,
}) => MaterialApp(
  home: MediaQuery(
    data: MediaQueryData(disableAnimations: system),
    child: RwTheme(
      tokens: RwTokens(appearance: {'reduced': reduced}),
      child: TickerMode(
        enabled: visible,
        child: Center(
          child: RwAction(
            selected: true,
            focusNode: focus,
            autofocus: focus != null,
            onPressed: activate,
            ripple: ripple,
            rippleColor: ink,
            child: SizedBox(
              key: _block,
              width: width,
              height: 32,
              child: const Text('Save'),
            ),
          ),
        ),
      ),
    ),
  ),
);

double _width(WidgetTester t) {
  final surface = find.byKey(_block);
  return (t.getTopRight(surface) - t.getTopLeft(surface)).dx;
}

Color _fill(WidgetTester t) {
  final box = t.widget<Container>(
    find.descendant(of: _action, matching: find.byType(Container)).first,
  );
  return (box.decoration! as BoxDecoration).color!;
}

void main() {
  final tokens = RwTokens();

  testWidgets(
    'touch release and a second press reverse from the painted size',
    (t) async {
      int taps = 0;
      await t.pumpWidget(_view(activate: () => taps++));
      final bounds = t.getRect(_action);
      final finger = await t.startGesture(bounds.center);
      await t.pump(kPressTimeout);
      for (var frame = 1; frame <= 3; frame++) {
        await t.pump(const Duration(milliseconds: 8));
        final expected = 1 - .03 * RwTokens.quickCurve.transform(frame / 10);
        expect(_width(t), closeTo(120 * expected, .001));
        expect(t.getRect(_action), bounds);
      }
      final interrupted = _width(t);
      await finger.up();
      await t.pump();
      expect(taps, 1);
      expect(_width(t), closeTo(interrupted, .0001));
      await t.pump(tokens.release * .2);
      final returning = _width(t);
      expect(returning, inExclusiveRange(interrupted, 120));
      final second = await t.startGesture(bounds.center);
      await t.pump();
      expect(_width(t), closeTo(returning, .0001));
      await t.pump(tokens.press * .25);
      expect(_width(t), lessThan(returning));
      await t.pump(tokens.press);
      expect(_width(t), closeTo(116.4, .001));
      expect(t.getRect(_action), bounds);
      await second.cancel();
      await t.pump();
      expect(_ink, findsNothing);
      await t.pump(tokens.release * .6);
      expect(_width(t), inExclusiveRange(120, 120.5));
      final peak = _width(t);
      final third = await t.startGesture(bounds.center);
      await t.pump();
      expect(_width(t), closeTo(peak, .0001));
      await t.pump(tokens.press);
      expect(_width(t), closeTo(116.4, .001));
      await third.up();
      await t.pumpAndSettle();
      expect(_width(t), 120);
      expect(taps, 2);
      expect(_ink, findsNothing);
      expect(t.binding.transientCallbackCount, 0);
    },
  );

  testWidgets(
    'mouse feedback stays local, cancels on drag and leaves no idle wave',
    (t) async {
      int taps = 0;
      await t.pumpWidget(_view(activate: () => taps++));
      expect(_ink, findsNothing);
      final box = t.getRect(_action);
      final point = box.topLeft + const Offset(13, 8);
      final mouse = await t.startGesture(point, kind: PointerDeviceKind.mouse);
      await t.pump(kPressTimeout);
      await t.pump(tokens.press);
      expect(_ink, findsOneWidget);
      expect(_ink, paints..circle(x: 13, y: 8));
      expect(t.getRect(_action), box);
      expect(
        _action.hitTestable(at: const Alignment(-.995, 0)),
        findsOneWidget,
      );
      await mouse.moveTo(box.bottomRight + const Offset(35, 15));
      await mouse.up();
      await t.pumpAndSettle();
      expect(taps, 0);
      expect(_width(t), 120);
      expect(_ink, findsNothing);
      await t.tapAt(point, kind: PointerDeviceKind.mouse);
      await t.pump();
      await t.pump(tokens.press);
      expect(_ink, paints..circle(x: 13, y: 8));
      expect(taps, 1);
      await t.pumpAndSettle();
      expect(_ink, findsNothing);
      expect(t.binding.transientCallbackCount, 0);
    },
  );

  testWidgets(
    'a small icon scales without a wave but a filled primary can opt in',
    (t) async {
      for (final ink in [null, const Color(0x1fffffff)]) {
        await t.pumpWidget(_view(activate: () {}, width: 32, ink: ink));
        final finger = await t.startGesture(t.getCenter(_action));
        await t.pump(kPressTimeout);
        await t.pump(tokens.press);
        expect(_width(t), closeTo(32 * .97, .001));
        expect(_ink, ink == null ? findsNothing : findsOneWidget);
        await finger.up();
        await t.pumpAndSettle();
      }
    },
  );

  testWidgets(
    'a scroll wins a held touch without activating the row or moving its anchor back',
    (t) async {
      final scroll = ScrollController();
      addTearDown(scroll.dispose);
      int taps = 0;
      await t.pumpWidget(
        MaterialApp(
          home: SingleChildScrollView(
            controller: scroll,
            child: Column(
              children: [
                const SizedBox(height: 220),
                RwAction(
                  onPressed: () => taps++,
                  child: const SizedBox(key: _block, width: 120, height: 36),
                ),
                const SizedBox(height: 900),
              ],
            ),
          ),
        ),
      );
      final pointer = await t.startGesture(t.getCenter(_action));
      await t.pump(kPressTimeout);
      await t.pump(tokens.press ~/ 2);
      expect(_ink, findsOneWidget);
      expect(_width(t), lessThan(120));
      await pointer.moveBy(const Offset(0, -30));
      await t.pump();
      await pointer.moveBy(const Offset(0, -65));
      await t.pump();
      expect(_ink, findsNothing);
      final offset = scroll.offset;
      expect(offset, greaterThan(0));
      await t.pump(tokens.release);
      expect(_width(t), 120);
      expect(scroll.offset, offset);
      await pointer.up();
      await t.pumpAndSettle();
      expect(taps, 0);
    },
  );

  testWidgets(
    'press frames reuse the action child and leave no scheduled animation',
    (t) async {
      int builds = 0, layouts = 0;
      final child = Builder(
        builder: (_) {
          builds++;
          return LayoutBuilder(
            builder: (_, constraints) {
              layouts++;
              return const SizedBox(width: 140, height: 36);
            },
          );
        },
      );
      await t.pumpWidget(
        MaterialApp(
          home: Center(
            child: RwAction(onPressed: () {}, child: child),
          ),
        ),
      );
      await t.pumpAndSettle();
      final resting = (builds, layouts);
      final gesture = await t.startGesture(t.getCenter(_action));
      await t.pump(kPressTimeout);
      for (var i = 0; i < 5; i++) {
        await t.pump(tokens.press ~/ 5);
        expect((builds, layouts), resting);
      }
      await gesture.up();
      await t.pump();
      for (var i = 0; i < 10; i++) {
        await t.pump(tokens.release ~/ 10);
        expect((builds, layouts), resting);
      }
      await t.pumpAndSettle();
      expect((builds, layouts), resting);
      expect(_ink, findsNothing);
      expect(t.binding.transientCallbackCount, 0);
    },
  );

  for (final mode in ['app', 'system', 'hidden', 'disabled']) {
    testWidgets('$mode stops both effects mid-press without replay', (t) async {
      var taps = 0;
      Widget view(bool changed) => _view(
        activate: changed && mode == 'disabled' ? null : () => taps++,
        reduced: changed && mode == 'app',
        system: changed && mode == 'system',
        visible: !changed || mode != 'hidden',
      );
      await t.pumpWidget(view(false));
      final rest = _fill(t);
      final finger = await t.startGesture(t.getCenter(_action));
      await t.pump(kPressTimeout);
      await t.pump(tokens.press ~/ 3);
      expect(_width(t), lessThan(120));
      expect(_ink, findsOneWidget);
      await t.pumpWidget(view(true));
      expect(_width(t), 120);
      expect(_ink, findsNothing);
      if (mode != 'disabled') expect(_fill(t), isNot(rest));
      await finger.up();
      await t.pump();
      await t.pumpWidget(view(false));
      await t.pump(tokens.release ~/ 3);
      expect(_fill(t), rest);
      expect(_width(t), 120);
      expect(_ink, findsNothing);
      expect(taps, mode == 'disabled' ? 0 : 1);
      await t.pumpAndSettle();
      expect(t.binding.transientCallbackCount, 0);
    });
  }

  testWidgets(
    'reduced motion preserves keyboard, focus, selection and semantic activation',
    (t) async {
      final focus = FocusNode();
      addTearDown(focus.dispose);
      int count = 0;
      Widget view(bool still) =>
          _view(activate: () => count++, focus: focus, system: still);
      await t.pumpWidget(view(false));
      await t.pumpAndSettle();
      expect(focus.hasPrimaryFocus, isTrue);
      await t.sendKeyEvent(LogicalKeyboardKey.enter);
      await t.pump();
      await t.pump(tokens.press ~/ 2);
      expect(_width(t), lessThan(120));
      await t.pumpWidget(view(true));
      expect(_width(t), 120);
      expect(focus.hasPrimaryFocus, isTrue);
      await t.pumpAndSettle();
      final rest = _fill(t);
      await t.sendKeyEvent(LogicalKeyboardKey.space);
      await t.pump();
      expect(_fill(t), isNot(rest));
      expect(_width(t), 120);
      expect(_ink, findsNothing);
      await t.pumpAndSettle();
      expect(_fill(t), rest);
      final node = t.getSemantics(_action);
      expect(
        node,
        matchesSemantics(
          label: 'Save',
          isButton: true,
          isSelected: true,
          hasSelectedState: true,
          isEnabled: true,
          hasEnabledState: true,
          isFocusable: true,
          isFocused: true,
          hasTapAction: true,
          hasFocusAction: true,
        ),
      );
      t.semantics.tap(find.semantics.byLabel('Save'));
      await t.pumpAndSettle();
      expect(count, 3);
      expect(_ink, findsNothing);
      expect(focus.hasPrimaryFocus, isTrue);
    },
  );
}
