import 'package:flutter/gestures.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/scroll.dart';
import 'package:rovewire_ui/src/design/tokens.dart';

Widget _host(Widget content, {bool reduced = false, bool system = false}) =>
    MediaQuery(
      data: MediaQueryData(disableAnimations: system),
      child: RwTheme(
        tokens: RwTokens(reducedMotion: reduced),
        child: Directionality(
          textDirection: TextDirection.ltr,
          child: Center(
            child: SizedBox(width: 380, height: 360, child: content),
          ),
        ),
      ),
    );

Future<void> _wheel(WidgetTester t, double dy, {double dx = 0, Offset? at}) =>
    t.sendEventToBinding(
      PointerScrollEvent(
        position: at ?? t.getCenter(find.byType(Scrollable).first),
        scrollDelta: Offset(dx, dy),
      ),
    );

Future<void> _step(WidgetTester t, int milliseconds) async {
  await t.pump();
  await t.pump(Duration(milliseconds: milliseconds));
}

Widget _list(
  ScrollController controller, {
  int count = 1000,
  bool reverse = false,
}) => ListView.builder(
  controller: controller,
  reverse: reverse,
  itemCount: count,
  itemExtent: 40,
  itemBuilder: (_, i) => Text('row $i'),
);

void main() {
  testWidgets(
    'a burst has intermediate frames, exact travel and one start/end',
    (t) async {
      final scroll = RwScrollController();
      addTearDown(scroll.dispose);
      int starts = 0, ends = 0;
      await t.pumpWidget(
        _host(
          NotificationListener<ScrollNotification>(
            onNotification: (event) {
              if (event is ScrollStartNotification) starts++;
              if (event is ScrollEndNotification) ends++;
              return false;
            },
            child: _list(scroll, count: 10000),
          ),
        ),
      );
      await _wheel(t, 120);
      expect(scroll.offset, 0);
      await _step(t, 24);
      expect(scroll.offset, inExclusiveRange(0, 120));
      for (var i = 0; i < 5; i++) {
        final before = scroll.offset;
        await _wheel(t, 120);
        await t.pump(const Duration(milliseconds: 10));
        expect(scroll.offset, greaterThan(before));
      }
      expect(scroll.offset, lessThan(720));
      await t.pumpAndSettle();
      expect(scroll.offset, 720);
      expect([starts, ends], [1, 1]);
      expect(find.text('row 18'), findsOneWidget);
      expect(find.byType(Text).evaluate().length, lessThan(40));
    },
  );

  testWidgets('reversal cancels pending distance, a jump or drag takes over', (
    t,
  ) async {
    final scroll = RwScrollController();
    addTearDown(scroll.dispose);
    await t.pumpWidget(_host(_list(scroll)));
    scroll.jumpTo(440);
    await _wheel(t, 360);
    await _step(t, 35);
    final at = scroll.offset;
    await _wheel(t, -120);
    await t.pump(const Duration(milliseconds: 16));
    expect(scroll.offset, lessThan(at));
    await t.pumpAndSettle();
    expect(scroll.offset, closeTo(at - 120, .001));
    await _wheel(t, 240);
    await _step(t, 20);
    scroll.jumpTo(512);
    await t.pumpAndSettle();
    expect(scroll.offset, 512);
    await _wheel(t, 240);
    await _step(t, 20);
    final gesture = await t.startGesture(t.getCenter(find.byType(Scrollable)));
    await gesture.moveBy(const Offset(0, 50));
    await gesture.moveBy(const Offset(0, 30));
    final held = scroll.offset;
    await t.pump(const Duration(milliseconds: 300));
    expect(scroll.offset, held);
    await gesture.up();
    await t.pumpAndSettle();
    expect(t.takeException(), isNull);
  });

  testWidgets('fine signals, app and platform reduced motion stay direct', (
    t,
  ) async {
    final scroll = RwScrollController();
    addTearDown(scroll.dispose);
    await t.pumpWidget(_host(_list(scroll)));
    await _wheel(t, 2.5);
    expect(scroll.offset, 2.5);
    await t.pumpWidget(_host(_list(scroll), reduced: true));
    await _wheel(t, 120);
    expect(scroll.offset, 122.5);
    await t.pumpWidget(_host(_list(scroll), system: true));
    await _wheel(t, 60);
    expect(scroll.offset, 182.5);
    expect(scroll.position.isScrollingNotifier.value, isFalse);
  });

  testWidgets('nested code scroller claims only its horizontal axis', (
    t,
  ) async {
    await t.pumpWidget(
      _host(
        RwScrollView(
          child: Column(
            children: [
              RwScrollView(
                scrollDirection: Axis.horizontal,
                child: const SizedBox(width: 2000, height: 120),
              ),
              const SizedBox(height: 2400),
            ],
          ),
        ),
      ),
    );
    final scrollables = t
        .stateList<ScrollableState>(find.byType(Scrollable))
        .toList();
    final y = scrollables.first.position;
    final x = scrollables.last.position;
    final at = t.getCenter(find.byType(Scrollable).last);
    await _wheel(t, 0, dx: 96, at: at);
    await _step(t, 40);
    expect(x.pixels, inExclusiveRange(0, 96));
    expect(y.pixels, 0);
    await t.pumpAndSettle();
    await _wheel(t, 80, at: at);
    await _step(t, 40);
    expect(y.pixels, inExclusiveRange(0, 80));
    await t.pumpAndSettle();
    expect([x.pixels, y.pixels], [96, 80]);
  });

  testWidgets(
    'edges, reverse axes, shrinking content and disposal stay bounded',
    (t) async {
      final scroll = RwScrollController();
      addTearDown(scroll.dispose);
      await t.pumpWidget(_host(_list(scroll, count: 20, reverse: true)));
      await _wheel(t, 120);
      expect(scroll.position.isScrollingNotifier.value, isFalse);
      await _wheel(t, -640);
      await _step(t, 20);
      expect(scroll.offset, inExclusiveRange(0, 440));
      await t.pumpWidget(_host(_list(scroll, count: 14, reverse: true)));
      await t.pumpAndSettle();
      expect(scroll.offset, 200);
      await _wheel(t, 100);
      await _step(t, 24);
      expect(scroll.offset, inExclusiveRange(100, 200));
      await t.pumpWidget(const SizedBox.shrink());
      await t.pumpAndSettle();
      expect(scroll.hasClients, isFalse);
      expect(t.takeException(), isNull);
    },
  );
}
