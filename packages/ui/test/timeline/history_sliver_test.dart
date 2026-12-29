import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/timeline/history_sliver.dart';

void main() {
  for (final reverse in [false, true]) {
    testWidgets(
      'a long scrollbar seek only constructs the destination viewport (reverse $reverse)',
      (tester) async {
        final scroll = ScrollController();
        addTearDown(scroll.dispose);
        final built = <int>[];
        const count = 3200, extent = 80.0;
        const seam = ValueKey('seam');
        final history = HistorySliver(
          delegate: SliverChildBuilderDelegate((context, index) {
            built.add(index);
            return SizedBox(key: ValueKey(index), height: extent);
          }, childCount: count),
        );
        await tester.pumpWidget(
          Directionality(
            textDirection: TextDirection.ltr,
            child: CustomScrollView(
              controller: scroll,
              center: reverse ? seam : null,
              anchor: reverse ? 1 : 0,
              scrollCacheExtent: const ScrollCacheExtent.pixels(220),
              slivers: [
                history,
                if (reverse)
                  const SliverToBoxAdapter(key: seam, child: SizedBox.shrink()),
              ],
            ),
          ),
        );
        final sign = reverse ? -1 : 1;
        for (final i in [68, 412, 1780, 320, 600, 218, 4, 0]) {
          built.clear();
          scroll.jumpTo(sign * i * extent);
          await tester.pumpAndSettle();
          expect(built.length, lessThan(30), reason: 'jump to $i');
          final row = find.byKey(ValueKey(i));
          expect(row, findsOneWidget);
          expect(
            reverse ? tester.getBottomLeft(row).dy : tester.getTopLeft(row).dy,
            closeTo(reverse ? 600 : 0, .01),
          );
          for (final j in [1, 2, 3, 4, 5]) {
            final a = tester.getRect(find.byKey(ValueKey(i + j - 1)));
            final b = tester.getRect(find.byKey(ValueKey(i + j)));
            expect(
              reverse ? b.bottom : a.bottom,
              closeTo(reverse ? a.top : b.top, .01),
            );
          }
        }
        await tester.pumpWidget(const SizedBox.shrink());
      },
    );
    testWidgets(
      'unequal rows stay adjacent on disjoint seeks (reverse $reverse)',
      (tester) async {
        final scroll = ScrollController();
        addTearDown(scroll.dispose);
        const seam = ValueKey('seam'), count = 3200;
        var built = 0;
        await tester.pumpWidget(
          Directionality(
            textDirection: TextDirection.ltr,
            child: CustomScrollView(
              controller: scroll,
              center: reverse ? seam : null,
              anchor: reverse ? 1 : 0,
              slivers: [
                HistorySliver(
                  delegate: SliverChildBuilderDelegate((context, index) {
                    built++;
                    return SizedBox(
                      key: ValueKey(index),
                      height: index == count - 1
                          ? 1600
                          : index.isEven
                          ? 60
                          : 100,
                    );
                  }, childCount: count),
                ),
                if (reverse)
                  const SliverToBoxAdapter(key: seam, child: SizedBox.shrink()),
              ],
            ),
          ),
        );
        double end() => reverse
            ? scroll.position.minScrollExtent
            : scroll.position.maxScrollExtent;
        for (final fraction in [.3, .84, .06, .5, 1.0, .13, .92, 0.0]) {
          built = 0;
          scroll.jumpTo(fraction * end());
          await tester.pumpAndSettle();
          expect(built, lessThan(32), reason: 'target $fraction');
          final rows =
              find
                  .byWidgetPredicate(
                    (w) => w is SizedBox && w.key is ValueKey<int>,
                  )
                  .evaluate()
                  .map((e) => (e.widget.key! as ValueKey<int>).value)
                  .toList()
                ..sort();
          expect(rows, isNotEmpty);
          expect(rows.first, closeTo(count * fraction, 32));
          Rect bounds(int i) => tester.getRect(find.byKey(ValueKey(i)));
          final start = bounds(rows.first), last = bounds(rows.last);
          expect(reverse ? last.top : start.top, lessThanOrEqualTo(.01));
          expect(
            reverse ? start.bottom : last.bottom,
            greaterThanOrEqualTo(599.99),
          );
          for (final i in rows.skip(1)) {
            final a = bounds(i - 1), b = bounds(i);
            expect(
              reverse ? b.bottom : a.bottom,
              closeTo(reverse ? a.top : b.top, .01),
            );
          }
          if (fraction == 1) {
            expect(rows.last, count - 1);
            expect(
              reverse ? last.top : last.bottom,
              closeTo(reverse ? 0 : 600, .01),
            );
          }
        }
        await tester.pumpWidget(const SizedBox.shrink());
      },
    );
  }
  testWidgets(
    'mixed extents keep small movements exact and both edges reachable',
    (tester) async {
      final scroll = ScrollController();
      addTearDown(scroll.dispose);
      final heights = List.generate(
        1200,
        (i) => i % 31 == 0 ? 360.0 : 36.0 + 15 * (i % 7),
      );
      await tester.pumpWidget(
        Directionality(
          textDirection: TextDirection.ltr,
          child: CustomScrollView(
            controller: scroll,
            slivers: [
              HistorySliver(
                delegate: SliverChildBuilderDelegate(
                  (context, i) =>
                      SizedBox(key: ValueKey(i), height: heights[i]),
                  childCount: heights.length,
                ),
              ),
            ],
          ),
        ),
      );
      for (final fraction in [.45, .82, .28, .68]) {
        scroll.jumpTo(scroll.position.maxScrollExtent * fraction);
        await tester.pumpAndSettle();
        final element = find
            .byWidgetPredicate((w) => w is SizedBox && w.key is ValueKey<int>)
            .evaluate()
            .firstWhere((e) {
              final r = e.findRenderObject()! as RenderBox;
              final y = r.localToGlobal(Offset.zero).dy;
              return y >= 100 && y < 550;
            });
        final finder = find.byKey(element.widget.key!);
        final y = tester.getTopLeft(finder).dy;
        for (final delta in [35.0, -35.0]) {
          final before = tester.getTopLeft(finder).dy;
          scroll.jumpTo(scroll.offset + delta);
          await tester.pumpAndSettle();
          expect(tester.getTopLeft(finder).dy, closeTo(before - delta, .01));
        }
        expect(tester.getTopLeft(finder).dy, closeTo(y, .01));
      }
      scroll.jumpTo(scroll.position.maxScrollExtent);
      await tester.pumpAndSettle();
      expect(
        tester.getBottomLeft(find.byKey(const ValueKey(1199))).dy,
        closeTo(600, .01),
      );
      scroll.jumpTo(0);
      await tester.pumpAndSettle();
      expect(
        tester.getTopLeft(find.byKey(const ValueKey(0))).dy,
        closeTo(0, .01),
      );
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );
}
