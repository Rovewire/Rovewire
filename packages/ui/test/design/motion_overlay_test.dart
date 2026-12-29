import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/design/overlay.dart';

final _surface = find.byWidgetPredicate(
  (w) => w is Opacity && w.alwaysIncludeSemantics && w.child is Transform,
);
final _trigger = find.text('Open');
double _value(WidgetTester t) => t.widget<Opacity>(_surface).opacity;

Widget _view(
  Widget child, {
  bool reduced = false,
  bool system = false,
  Alignment alignment = Alignment.center,
}) => MaterialApp(
  builder: (context, nav) => MediaQuery(
    data: MediaQuery.of(context).copyWith(disableAnimations: system),
    child: RwTheme(
      tokens: RwTokens(reducedMotion: reduced),
      child: nav!,
    ),
  ),
  home: Scaffold(
    body: Align(alignment: alignment, child: child),
  ),
);

Widget _menu(VoidCallback choose, {int extra = 0}) => AnchorMenu(
  label: 'Select',
  choices: () => [
    choice('Disabled', null),
    choice('First', choose),
    for (var i = 0; i < extra; i++) choice('Row $i', choose),
  ],
  child: const SizedBox(
    width: 100,
    height: 36,
    child: Center(child: Text('Open')),
  ),
);

Widget _sheet(Widget child) => Builder(
  builder: (ctx) => RwButton(
    label: 'Open',
    autofocus: true,
    onPressed: () =>
        showSheet<void>(ctx, title: 'Sheet', builder: (_) => child),
  ),
);

Future<void> _open(WidgetTester t) async {
  await t.tap(_trigger);
  await t.pump();
  await t.pump();
}

void main() {
  final tokens = RwTokens();
  for (final above in [true, false]) {
    testWidgets('menu opens from its anchor and exits faster, above=$above', (
      t,
    ) async {
      var selected = 0;
      await t.pumpWidget(
        _view(
          _menu(() => selected++),
          alignment: above ? Alignment.bottomRight : Alignment.topLeft,
        ),
      );
      final anchor = t.getRect(_trigger);
      await _open(t);
      final menu = find.byType(ListView);
      final start = t.getTopLeft(menu);
      final bounds = t.getRect(_surface);
      expect(_value(t), 0);
      expect(find.semantics.byLabel('First'), findsOne);
      expect(bounds.left, greaterThanOrEqualTo(8));
      expect(bounds.right, lessThanOrEqualTo(792));
      for (var i = 1; i <= 5; i++) {
        await t.pump(tokens.fast ~/ 5);
        final progress = RwTokens.quickCurve.transform(i / 5);
        expect(_value(t), closeTo(progress, .001));
        expect(t.getRect(_surface), bounds);
        expect(
          t.getTopLeft(menu).dy - start.dy,
          closeTo((above ? -4 : 4) * progress, .001),
        );
        expect(t.getRect(_trigger), anchor);
      }
      await t.tapAt(const Offset(400, 300));
      await t.pump();
      expect(_value(t), 1);
      await t.pump(tokens.exit ~/ 2);
      expect(_value(t), closeTo(1 - RwTokens.quickCurve.transform(.5), .001));
      expect(t.getRect(_surface), bounds);
      expect(find.text('First').hitTestable(), findsNothing);
      expect(find.semantics.byLabel('First'), findsNothing);
      await t.pump(tokens.exit ~/ 2);
      // The final paint is at the duration boundary. Navigator disposes
      // the route once its ticker reports completion on the next frame.
      if (_surface.evaluate().isNotEmpty) expect(_value(t), 0);
      await t.pumpAndSettle();
      expect(menu, findsNothing);
      expect(selected, 0);
    });
  }

  testWidgets(
    'an entering menu accepts Enter, reverses in place and restores focus once',
    (t) async {
      int selected = 0;
      await t.pumpWidget(_view(_menu(() => selected++)));
      await t.sendKeyEvent(LogicalKeyboardKey.tab);
      await t.pump();
      final initial = FocusManager.instance.primaryFocus;
      await t.sendKeyEvent(LogicalKeyboardKey.enter);
      await t.pump();
      await t.pump();
      await t.pump(tokens.fast ~/ 4);
      expect(FocusManager.instance.primaryFocus, isNot(same(initial)));
      final current = _value(t);
      final position = t.getTopLeft(find.text('First'));
      expect(current, inExclusiveRange(0, 1));
      await t.sendKeyEvent(LogicalKeyboardKey.enter);
      await t.pump();
      expect(selected, 1);
      expect(_value(t), closeTo(current, .0001));
      expect(t.getTopLeft(find.text('First')), position);
      await t.pump(tokens.exit * (current / 2));
      expect(
        _value(t),
        closeTo(current * (1 - RwTokens.quickCurve.transform(.5)), .002),
      );
      await t.pumpAndSettle();
      expect(_surface, findsNothing);
      expect(FocusManager.instance.primaryFocus, same(initial));
      expect(selected, 1);
    },
  );

  testWidgets(
    'a menu row accepts its final edge during travel and pops only once',
    (t) async {
      int selected = 0;
      await t.pumpWidget(_view(_menu(() => selected++)));
      await _open(t);
      final row = find.ancestor(
        of: find.text('First'),
        matching: find.byType(RwAction),
      );
      final end = t.getBottomLeft(row) + const Offset(45, 3);
      await t.tapAt(end);
      await t.pump();
      expect(selected, 1);
      await t.pumpAndSettle();
      expect(_surface, findsNothing);
      expect(selected, 1);
    },
  );

  testWidgets(
    'sheet entrance and interrupted exit share scale and scrim progress',
    (t) async {
      await t.pumpWidget(_view(_sheet(const Text('Contents'))));
      await t.pumpAndSettle();
      final initial = FocusManager.instance.primaryFocus;
      await _open(t);
      final bounds = t.getRect(_surface);
      double scale() => (t.widget<Opacity>(_surface).child! as Transform)
          .transform
          .entry(0, 0);
      double scrim() => t
          .widget<AnimatedModalBarrier>(find.byType(AnimatedModalBarrier).last)
          .color
          .value!
          .a;
      expect(scale(), closeTo(.975, .0001));
      for (var i = 1; i <= 4; i++) {
        await t.pump(tokens.panel ~/ 16);
        final value = RwTokens.panelCurve.transform(i / 16);
        expect(_value(t), closeTo(value, .001));
        expect(scale(), closeTo(.975 + .025 * value, .0001));
        expect(scrim(), closeTo(.24 * value, .001));
        expect(t.getRect(_surface), bounds);
      }
      final current = _value(t);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pump();
      expect(_value(t), closeTo(current, .0001));
      await t.pump(tokens.panelExit * (current / 4));
      final leaving = current * (1 - RwTokens.panelCurve.transform(.25));
      expect(_value(t), closeTo(leaving, .002));
      expect(scale(), closeTo(.975 + .025 * leaving, .0001));
      expect(scrim(), closeTo(.24 * leaving, .001));
      expect(t.getRect(_surface), bounds);
      await t.pumpAndSettle();
      expect(_surface, findsNothing);
      expect(FocusManager.instance.primaryFocus, same(initial));
    },
  );

  testWidgets(
    'a locally reduced trigger skips both directions under a root navigator',
    (t) async {
      await t.pumpWidget(
        MaterialApp(
          home: RwTheme(
            tokens: RwTokens(reducedMotion: true),
            child: Center(child: _menu(() {})),
          ),
        ),
      );
      await _open(t);
      expect(_value(t), 1);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pump();
      await t.pump();
      expect(_surface, findsNothing);
    },
  );

  testWidgets(
    'muting a visible route settles motion without a replay on resume',
    (t) async {
      final menu = _menu(() {});
      Widget view(bool active) =>
          TickerMode(enabled: active, child: _view(menu));
      await t.pumpWidget(view(true));
      await _open(t);
      await t.pump(tokens.fast ~/ 5);
      expect(_value(t), inExclusiveRange(0, 1));
      await t.pumpWidget(view(false));
      expect(_value(t), 1);
      await t.pumpWidget(view(true));
      expect(_value(t), 1);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(_surface, findsNothing);
    },
  );

  for (final system in [false, true]) {
    testWidgets(
      'reduction (system=$system) keeps the menu scroll position and stops the exit',
      (t) async {
        final menu = _menu(() {}, extra: 40);
        Widget view(bool still) =>
            _view(menu, reduced: still && !system, system: still && system);
        await t.pumpWidget(view(false));
        await _open(t);
        await t.pump(tokens.fast ~/ 5);
        expect(_value(t), inExclusiveRange(0, 1));
        final list = find.descendant(
          of: _surface,
          matching: find.byType(Scrollable),
        );
        final state = t.state<ScrollableState>(list);
        state.position.jumpTo(91);
        await t.pump();
        final focused = FocusManager.instance.primaryFocus;
        await t.pumpWidget(view(true));
        expect(t.state(list), same(state));
        expect(state.position.pixels, 91);
        expect(FocusManager.instance.primaryFocus, same(focused));
        expect(_value(t), 1);
        await t.pumpWidget(view(false));
        expect(_value(t), 1);
        await t.tapAt(const Offset(8, 8));
        await t.pump();
        await t.pump(tokens.exit ~/ 5);
        expect(_value(t), inExclusiveRange(0, 1));
        await t.pumpWidget(view(true));
        if (_surface.evaluate().isNotEmpty) expect(_value(t), 0);
        await t.pump();
        expect(_surface, findsNothing);
        expect(_trigger.hitTestable(), findsOneWidget);
      },
    );

    testWidgets(
      'reduction (system=$system) keeps sheet input and settles both directions',
      (t) async {
        final focus = FocusNode();
        final input = TextEditingController();
        addTearDown(focus.dispose);
        addTearDown(input.dispose);
        final sheet = _sheet(
          TextField(controller: input, focusNode: focus, autofocus: true),
        );
        Widget view(bool still) =>
            _view(sheet, reduced: still && !system, system: still && system);
        await t.pumpWidget(view(false));
        await _open(t);
        await t.pump(tokens.panel ~/ 6);
        expect(_value(t), inExclusiveRange(0, 1));
        await t.showKeyboard(find.byType(TextField));
        const editing = TextEditingValue(
          text: 'ni',
          selection: TextSelection.collapsed(offset: 2),
          composing: TextRange(start: 0, end: 2),
        );
        t.testTextInput.updateEditingValue(editing);
        final field = t.state(find.byType(EditableText));
        await t.pumpWidget(view(true));
        expect(_value(t), 1);
        expect(t.state(find.byType(EditableText)), same(field));
        expect(focus.hasPrimaryFocus, isTrue);
        expect(input.value, editing);
        final scrim = t.widget<ModalBarrier>(find.byType(ModalBarrier).last);
        expect(scrim.color!.a, closeTo(.24, .001));
        await t.tap(find.byTooltip('关闭'));
        await t.pump();
        await t.pump();
        expect(_surface, findsNothing);
        await _open(t);
        expect(_value(t), 1);
        await t.pumpWidget(view(false));
        expect(_value(t), 1);
        await t.tapAt(const Offset(10, 10));
        await t.pump();
        await t.pump(tokens.panelExit ~/ 5);
        expect(_value(t), inExclusiveRange(0, 1));
        await t.pumpWidget(view(true));
        if (_surface.evaluate().isNotEmpty) expect(_value(t), 0);
        await t.pump();
        expect(_surface, findsNothing);
        expect(_trigger.hitTestable(), findsOneWidget);
      },
    );
  }
}
