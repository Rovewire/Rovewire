import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/more/overview.dart';
import 'package:rovewire_ui/src/more/usage.dart';

Future<void> mount(
  WidgetTester tester,
  Stream<List<TokenDay>> Function(DateTime, DateTime) load,
) async {
  await tester.pumpWidget(
    MaterialApp(
      home: Scaffold(body: TokenOverview(load: load)),
    ),
  );
  await tester.pumpAndSettle();
}

void main() {
  testWidgets('Calendar bounds, combined daily peaks and per-agent totals', (
    t,
  ) async {
    final calls = <(DateTime, DateTime)>[];
    await mount(t, (start, end) async* {
      calls.add((start, end));
      yield [
        TokenDay(day: start, agent: 'codex', tokens: 30),
        TokenDay(day: start, agent: 'claude-code', tokens: 50),
        TokenDay(
          day: DateUtils.addDaysToDate(end, -1),
          agent: 'codex',
          tokens: 20,
        ),
        TokenDay(day: end, agent: 'pi', tokens: 400),
      ];
    });
    final today = DateUtils.dateOnly(DateTime.now());
    final next = DateUtils.addDaysToDate(today, 1);
    expect(calls.single, (DateUtils.addDaysToDate(today, -29), next));
    expect(find.text('100'), findsOneWidget);
    expect(find.text('80'), findsOneWidget);
    expect(find.text('50.0%'), findsNWidgets(2));
    expect(find.text('Codex'), findsOneWidget);
    expect(find.text('Claude Code'), findsOneWidget);
    expect(find.text('Pi'), findsNothing);
    for (final (label, days) in [('近 7 天', 7), ('今天', 1), ('近 30 天', 30)]) {
      await t.tap(find.text(label));
      await t.pumpAndSettle();
      expect(calls.last, (DateUtils.addDaysToDate(today, 1 - days), next));
      expect(find.text('单日峰值'), days == 1 ? findsNothing : findsOneWidget);
    }
    await t.tap(find.text('自定义'));
    await t.pumpAndSettle();
    final range = DateTimeRange(
      start: DateTime(2024, 2, 28),
      end: DateTime(2024, 2, 29),
    );
    Navigator.of(t.element(find.byType(DateRangePickerDialog))).pop(range);
    await t.pumpAndSettle();
    expect(calls.last, (range.start, DateTime(2024, 3, 1)));
    await t.tap(find.byTooltip('刷新用量'));
    await t.pumpAndSettle();
    expect(calls.length, 6);
    expect(calls.last, (range.start, DateTime(2024, 3, 1)));
  });

  testWidgets('Narrow layout, retry, empty query and late response', (t) async {
    await t.binding.setSurfaceSize(const Size(320, 740));
    addTearDown(() => t.binding.setSurfaceSize(null));
    var calls = 0;
    final stalled = StreamController<List<TokenDay>>();
    await mount(t, (start, end) {
      switch (++calls) {
        case 1:
          return Stream.error(StateError('offline'));
        case 2:
          return Stream.value([]);
        case 3:
          return stalled.stream;
        default:
          return Stream.value([
            TokenDay(day: start, agent: 'pi', tokens: 18400000000),
          ]);
      }
    });
    await t.tap(find.text('无法读取用量，点此重试'));
    await t.pumpAndSettle();
    expect(find.textContaining('暂无 Token 记录'), findsOneWidget);
    await t.tap(find.text('今天'));
    await t.pump();
    expect(find.text('汇总中'), findsOneWidget);
    expect(find.textContaining('暂无 Token 记录'), findsNothing);
    final day = DateUtils.dateOnly(DateTime.now());
    stalled.add([TokenDay(day: day, agent: 'codex', tokens: 41)]);
    await t.pump();
    await t.pump();
    expect(find.text('Codex'), findsOneWidget);
    expect(find.text('汇总中'), findsOneWidget);
    stalled.add([TokenDay(day: day, agent: 'codex', tokens: 95)]);
    await t.pump();
    await t.pump();
    expect(find.text('95'), findsNWidgets(2));
    await t.tap(find.text('近 7 天'));
    await t.pump();
    expect(stalled.hasListener, isFalse);
    expect(find.text('Codex'), findsNothing);
    unawaited(stalled.close());
    await t.pumpAndSettle();
    expect(find.text('汇总中'), findsNothing);
    expect(find.text('Pi'), findsOneWidget);
    expect(find.text('184亿'), findsNWidgets(2));
  });
}
