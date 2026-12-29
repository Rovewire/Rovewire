import 'dart:async';
import 'dart:ui' show PointerDeviceKind;
import 'package:flutter/gestures.dart' show PointerScrollEvent;
import 'package:flutter/rendering.dart' show RenderParagraph;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/timeline/timeline.dart';

const consent = ['changes.summary', 'changes.diff', 'resource.read'];
const sample = <Json>[
  {'kind': 'user', 'text': '切换会话再回来，能回到刚才读的那一段吗？', 'cursor': '1'},
  {'kind': 'assistant', 'text': '我先检查会话切换时保存的位置。', 'cursor': '2'},
  {
    'kind': 'tool',
    'cursor': '3',
    'name': 'read',
    'status': 'completed',
    'callId': 'tool-2',
    'arguments': {'command': 'read src/position.ts'},
    'argumentsState': 'available',
    'availability': 'available',
    'output': '读取了 38 行，找到保存阅读位置的逻辑。',
  },
  {
    'kind': 'tool',
    'cursor': '4',
    'name': 'bash',
    'status': 'completed',
    'callId': 'tool-3',
    'arguments': {'command': 'node --test test/position.test.ts'},
    'argumentsState': 'available',
    'availability': 'available',
    'output': '3 项通过，0 项失败。',
  },
  {
    'kind': 'assistant',
    'cursor': '5',
    'text':
        '已补上 **按会话恢复**。再次打开时，先找到上次可见的消息，再恢复到这一段。\n\n- 切换工作区会保留草稿。\n- 回看历史时，新消息不会把页面拉到底部。',
  },
  {
    'kind': 'event',
    'cursor': '6',
    'eventKey': 'workspace.changes',
    'value': {'seq': '5', 'lifetime': 'session'},
  },
];

Future<Json> changes(String action, Json payload) async => {
  'result': {
    'value': {
      'availability': 'available',
      'data': action == 'summary'
          ? {
              'added': 27,
              'deleted': 8,
              'files': [
                {'path': 'src/position.ts', 'added': 19, 'deleted': 5},
                {'path': 'test/position.test.ts', 'added': 8, 'deleted': 3},
              ],
            }
          : {
              'diff':
                  '@@ -15,2 +15,2 @@\n-const start = 0;\n+const start = anchor ?? 0;\n return start;',
            },
    },
  },
};

Json session(
  List<Json> rows, {
  String key = 's',
  bool more = false,
  String? live,
}) => {
  'key': key,
  'sessionId': 'session-$key',
  'epoch': '1',
  'viewId': 'view-$key',
  'rows': rows,
  'features': consent,
  'hasMore': more,
  'running': live != null,
  if (live != null)
    'drafts': [
      {'kind': 'agent', 'text': live},
    ],
};

List<Json> transcript(int n, {int from = 0}) => [
  for (int i = from; i < from + n; i++) ...<Json>[
    {
      'kind': 'user',
      'text': 'question-$i',
      'messageId': 'u$i',
      'cursor': '${2 * i + 1}',
    },
    {
      'kind': 'assistant',
      'text': 'answer-$i',
      'messageId': 'a$i',
      'cursor': '${2 * i + 2}',
    },
  ],
];

class Pane {
  final scroll = ScrollController(keepScrollOffset: false);
  final reader = TimelineController();
  final saved = <Json>[];
  final copies = <String>[],
      quotes = <String>[],
      links = <String>[],
      media = <Json>[];
  TimelineData? previous;
  ValueChanged<Json>? onSave;
  Future<void> Function() load = () async {};
  Future<void> Function(String)? seek;
  Future<Json> Function(String, Json) fetch = changes;
  Future<void> show(
    WidgetTester tester,
    Json input, {
    double width = 1200,
    bool dark = false,
    bool reduced = true,
    bool settle = true,
    bool loadingOlder = false,
    bool ready = true,
    double height = 760,
    double size = 15,
  }) async {
    final phone = width <= 780;
    final top = phone ? 50.0 : 54.0;
    final data = TimelineData.fromSnapshot(
      input,
      previous: previous,
      bindingReady: ready,
      instance: 'app',
    );
    previous = data;
    tester.view.devicePixelRatio = 1;
    tester.view.physicalSize = Size(width, height);
    await tester.pumpWidget(
      MaterialApp(
        home: RwTheme(
          tokens: RwTokens(
            dark: dark,
            reducedMotion: reduced,
            appearance: {'size': size.toInt()},
          ),
          child: Material(
            child: Stack(
              children: [
                Positioned(
                  top: top,
                  bottom: phone ? 118 : 120,
                  left: phone ? 0 : 268,
                  right: 0,
                  child: ConversationTimeline(
                    data: data,
                    controller: scroll,
                    timelineController: reader,
                    onBookmarkChanged: (value) {
                      saved.add(value);
                      onSave?.call(value);
                    },
                    loadingOlder: loadingOlder,
                    onChanges: fetch,
                    onMedia: media.add,
                    onLink: links.add,
                    onQuote: quotes.add,
                    onCopy: (text) async {
                      copies.add(text);
                    },
                    onOlder: load,
                    onSeekHistory: seek,
                  ),
                ),
              ],
            ),
          ),
        ),
      ),
    );
    if (settle) await tester.pumpAndSettle();
  }
}

Finder text(String s) => find.text(s, findRichText: true);
Finder containsText(String s) => find.textContaining(s, findRichText: true);
void main() {
  testWidgets(
    'the turn rail updates only the old and new selection on scroll',
    (tester) async {
      final pane = Pane();
      await pane.show(tester, session(transcript(22)));
      Finder mark(int n) => find.byWidgetPredicate(
        (w) =>
            w is Semantics &&
            w.properties.label?.startsWith('第 $n 轮 · ') == true,
      );
      Semantics state(int n) => tester.widget<Semantics>(mark(n));
      expect(state(22).properties.selected, isTrue);
      final untouched = state(1);
      pane.scroll.jumpTo(pane.scroll.offset - 300);
      await tester.pumpAndSettle();
      expect(state(22).properties.selected, isFalse);
      expect(state(1), same(untouched));
      expect(
        [
          for (int i = 1; i <= 22; i++) state(i).properties.selected,
        ].where((v) => v == true),
        hasLength(1),
      );
      await tester.tap(mark(5));
      await tester.pumpAndSettle();
      expect(state(5).properties.selected, isTrue);
      expect(text('question-4'), findsOneWidget);
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  for (final reverse in [false, true]) {
    testWidgets(
      'a keyboard can open message actions without hovering ($reverse)',
      (tester) async {
        final pane = Pane();
        await pane.show(
          tester,
          session([
            {'kind': 'assistant', 'text': '键盘消息', 'cursor': '1'},
          ]),
          reduced: false,
        );
        expect(find.byTooltip('复制消息'), findsNothing);
        expect(find.byTooltip('引用消息'), findsNothing);
        if (reverse)
          await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
        for (
          var i = 0;
          i < 6 && find.byTooltip('引用消息').evaluate().isEmpty;
          i++
        ) {
          await tester.sendKeyEvent(LogicalKeyboardKey.tab);
          await tester.pumpAndSettle();
        }
        if (reverse) await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
        expect(find.byTooltip('引用消息'), findsOneWidget);
        await tester.sendKeyEvent(LogicalKeyboardKey.enter);
        await tester.pumpAndSettle();
        expect(reverse ? pane.quotes : pane.copies, ['键盘消息']);
        expect(reverse ? pane.copies : pane.quotes, isEmpty);
        await tester.pumpWidget(const SizedBox.shrink());
      },
    );
  }

  testWidgets(
    'flowing tool discloses only arguments until its own result arrives',
    (tester) async {
      final pane = Pane();
      const input = {
        'kind': 'tool',
        'name': 'read',
        'callId': 'tool-1',
        'argumentsState': 'available',
        'arguments': {'filePath': 'index.html'},
        'availability': 'available',
        'output': 'read complete',
      };
      final running = {
        ...session([]),
        'running': true,
        'liveTools': [
          {...input, 'status': 'pending'},
        ],
      };
      await pane.show(tester, running, reduced: false, settle: false);
      await tester.pump(const Duration(milliseconds: 350));
      expect(find.byType(RwToolFlow), findsOneWidget);
      expect(find.textContaining('等待中'), findsNothing);
      expect(find.text('参数'), findsNothing);
      await tester.tap(find.byType(RwToolFlow));
      await tester.pump();
      await tester.pump(const Duration(milliseconds: 350));
      expect(find.text('参数'), findsOneWidget);
      expect(find.text('输出'), findsNothing);
      expect(find.textContaining('read complete'), findsNothing);
      expect(find.text('输出受限'), findsNothing);
      await pane.show(tester, {
        ...session([
          {...input, 'cursor': '1', 'status': 'completed'},
        ]),
        'running': true,
      }, reduced: false);
      expect(find.byType(RwToolFlow), findsNothing);
      expect(find.text('参数'), findsOneWidget);
      expect(find.text('输出'), findsOneWidget);
      expect(
        find.textContaining('read complete', findRichText: true),
        findsOneWidget,
      );
    },
  );
  for (final mobile in [false, true]) {
    testWidgets(
      'same synthetic session layout, disclosures and diff at ${mobile ? 390 : 1200}',
      (tester) async {
        final pane = Pane();
        await pane.show(
          tester,
          session(sample),
          width: mobile ? 390 : 1200,
          height: mobile ? 844 : 760,
          dark: mobile,
        );
        expect(pane.reader.attached, isTrue);
        final bubble = tester.getRect(
          find.byKey(const ValueKey('bubble:user:user:cursor:1')),
        );
        final prose = tester.getRect(text('我先检查会话切换时保存的位置。'));
        final process = tester.getRect(text('1 次读取 · 1 条命令'));
        final card = tester.getRect(
          find
              .ancestor(of: text('已修改 2 个文件'), matching: find.byType(RwAction))
              .first,
        );
        expect(bubble.right, closeTo(mobile ? 374 : 1118, 1));
        expect(bubble.top, closeTo(mobile ? 68 : 72, 1));
        expect(bubble.height, closeTo(mobile ? 67.5 : 46.75, 1));
        expect(prose.left, closeTo(mobile ? 16 : 350, 1));
        expect(prose.top, closeTo(mobile ? 150.5 : 137.75, 1));
        expect(process.top, closeTo(mobile ? 194.75 : 186, 1.5));
        expect(card.width, closeTo(mobile ? 356 : 766, 1));
        expect(card.height, closeTo(36, 1));
        expect(card.top, closeTo(mobile ? 368.75 : 341.75, 2));
        expect(text('+27'), findsOneWidget);
        expect(text('−8'), findsOneWidget);
        await tester.tap(text('1 次读取 · 1 条命令'));
        await tester.pumpAndSettle();
        expect(containsText('read src/position.ts'), findsOneWidget);
        await tester.tap(containsText('read src/position.ts'));
        await tester.pumpAndSettle();
        expect(containsText('读取了 38 行'), findsOneWidget);
        expect(pane.reader.locateEvent(callId: 'tool-3'), isTrue);
        await tester.pumpAndSettle();
        expect(containsText('3 项通过'), findsOneWidget);
        expect(pane.reader.locateEvent(seq: '5', fileIndex: 0), isTrue);
        await tester.pumpAndSettle();
        expect(text('position.ts'), findsOneWidget);
        expect(text('+const start = anchor ?? 0;'), findsOneWidget);
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets('media access, copy, quote, file references and web links', (
    tester,
  ) async {
    final pane = Pane();
    const message =
        '[说明](https://example.org) 和 [rovewire-ref:/work/file.dart#L12]\n\n```dart\n  int x = 1;\n```\n\n| a | b |\n|---|---|\n| 甲 | 乙 |';
    await pane.show(
      tester,
      session([
        {
          'kind': 'assistant',
          'cursor': '3',
          'text': message,
          'media': [
            {
              'type': 'image',
              'resourceId': 'file',
              'name': 'map.png',
              'availability': 'available',
            },
            {
              'type': 'video',
              'resourceId': 'secret',
              'availability': 'restricted',
              'name': 'private',
            },
          ],
        },
      ]),
    );
    expect(text('甲'), findsOneWidget);
    await tester.tap(text('说明'));
    await tester.tap(text('file.dart:12'));
    await tester.tap(text('复制'));
    await tester.tap(text('map.png'));
    await tester.pump();
    expect(pane.links, ['https://example.org']);
    expect(pane.copies, ['/work/file.dart', '  int x = 1;']);
    expect(pane.media.single['resourceId'], 'file');
    expect(text('private'), findsNothing);
    expect(text('附件受限'), findsOneWidget);
    final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
    await mouse.addPointer(location: tester.getCenter(text('甲')));
    await mouse.moveTo(tester.getCenter(text('乙')));
    await tester.pumpAndSettle();
    await tester.tap(find.byTooltip('引用消息'));
    await tester.pumpAndSettle();
    expect(pane.quotes, [message]);
    await mouse.removePointer();
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'reading anchor remains still on prepend, streaming, switch and restart',
    (tester) async {
      final pane = Pane();
      final rows = transcript(80, from: 20);
      await pane.show(tester, session(rows, more: true));
      expect(pane.scroll.position.extentAfter, lessThan(1));
      expect(pane.reader.locateMessage(ordinal: 31), isTrue);
      await tester.pumpAndSettle();
      expect(text('question-50'), findsOneWidget);
      final y = tester.getTopLeft(text('question-50')).dy;
      expect(y, inInclusiveRange(54, 220));
      await pane.show(
        tester,
        session([...transcript(20), ...rows], live: 'stream'),
      );
      expect(tester.getTopLeft(text('question-50')).dy, closeTo(y, 1));
      expect(pane.reader.unread, isTrue);
      expect(text('有新消息'), findsOneWidget);
      final record = pane.reader.readBookmark();
      expect(
        record.keys,
        unorderedEquals([
          'v',
          'follow',
          'id',
          'offset',
          'view',
          'tail',
          'position',
          'unread',
        ]),
      );
      final anchor = pane.previous!.history.firstWhere(
        (item) => item.id == record['id'],
      );
      expect(record['position'], anchor.cursor);
      expect(record['unread'], isTrue);
      expect(record.toString(), isNot(contains('question')));
      await pane.show(tester, session(sample, key: 'other'));
      expect(text('question-50'), findsNothing);
      await pane.show(tester, session(rows, more: true));
      expect(tester.getTopLeft(text('question-50')).dy, closeTo(y, 1));
      expect(pane.reader.unread, isTrue);
      final second = Pane();
      second.reader.restoreBookmark({...record, 'term': 'never persist'});
      expect(second.reader.readBookmark(), record);
      await second.show(tester, {...session(rows), 'bindingId': 'rebound'});
      expect(tester.getTopLeft(text('question-50')).dy, closeTo(y, 1));
      expect(second.reader.unread, isTrue);
      await tester.drag(find.byType(CustomScrollView), const Offset(0, -230));
      await tester.pumpAndSettle();
      expect(second.saved, isNotEmpty);
      expect(second.saved.last, second.reader.readBookmark());
      second.reader.restoreBookmark({
        'v': 1,
        'follow': false,
        'id': 'missing',
        'offset': -80,
      });
      await tester.pumpAndSettle();
      expect(second.reader.following, isTrue);
      expect(second.scroll.position.extentAfter, lessThan(1));
    },
  );

  for (final size in [15.0, 20.0]) {
    testWidgets('the first result clears the find bar at size $size', (
      tester,
    ) async {
      final pane = Pane();
      final data = session([
        for (var i = 1; i <= 150; i++)
          {'kind': 'user', 'cursor': '$i', 'text': '核对第 $i 号航标'},
      ]);
      await pane.show(tester, data, size: size, width: 390, height: 844);
      pane.reader.openSearch('核对第 ');
      await tester.pumpAndSettle();
      expect(pane.reader.matchCount, 150);
      final line = containsText('核对第 1 号航标');
      final bar = find.byType(TextField);
      expect(line, findsOneWidget);
      expect(
        tester.getTopLeft(line).dy,
        greaterThan(tester.getBottomLeft(bar).dy + 4),
      );
      expect(tester.getBottomLeft(line).dy, lessThan(844 - 118));
    });
  }

  testWidgets('4200 line code stays lazy, distant find and exact copy', (
    tester,
  ) async {
    final pane = Pane();
    final code = List.generate(4200, (i) => 'const route_$i = $i;').join('\n');
    final data = session([
      {'kind': 'user', 'text': 'paths', 'cursor': '1'},
      {'kind': 'assistant', 'cursor': '2', 'text': '```ts\n$code\n```'},
    ]);
    await pane.show(tester, data);
    expect(containsText('route_4199 '), findsOneWidget);
    expect(containsText('route_0 '), findsNothing);
    expect(find.byType(RichText).evaluate().length, lessThan(45));
    pane.reader.openSearch('route_2058 ');
    await tester.pumpAndSettle();
    expect(pane.reader.matchCount, 1);
    final rect = tester.getRect(
      find
          .descendant(
            of: find.byType(CustomScrollView),
            matching: containsText('route_2058 '),
          )
          .first,
    );
    expect(rect.top, lessThan(640));
    expect(rect.bottom, greaterThan(54));
    await tester.sendKeyEvent(LogicalKeyboardKey.escape);
    await tester.pumpAndSettle();
    expect(pane.reader.searching, isFalse);
    expect(pane.reader.locateMessage(ordinal: 1), isTrue);
    await tester.pumpAndSettle();
    await tester.tap(text('复制'));
    await tester.pump();
    expect(pane.copies.single, code);
    await tester.pumpWidget(const SizedBox.shrink());
  });

  testWidgets(
    'wrapped hits inside a single very long styled paragraph are visible',
    (tester) async {
      final pane = Pane();
      final data = session([
        {
          'kind': 'assistant',
          'cursor': '2',
          'text': '**${'文' * 66000}needle尾${'中' * 20000}**',
        },
      ]);
      await pane.show(tester, data, width: 390, height: 844);
      expect(containsText('needle尾'), findsNothing);
      pane.reader.openSearch('needle');
      await tester.pumpAndSettle();
      expect(pane.reader.matchCount, 1);
      final paragraph = tester.renderObject<RenderParagraph>(
        find.byWidgetPredicate(
          (w) => w is RichText && w.text.toPlainText().contains('needle尾'),
        ),
      );
      final first = paragraph.text.toPlainText().indexOf('needle');
      final box = paragraph
          .getBoxesForSelection(
            TextSelection(baseOffset: first, extentOffset: first + 6),
          )
          .first;
      final y = paragraph.localToGlobal(Offset(box.left, box.top)).dy;
      expect(y, inInclusiveRange(96, 700));
      expect(find.byType(RichText).evaluate().length, lessThan(45));
      await tester.pumpWidget(const SizedBox.shrink());
    },
  );

  testWidgets('large history seeks do not mount intervening rows', (
    tester,
  ) async {
    final pane = Pane();
    final rows = transcript(1606);
    await pane.show(tester, session(rows));
    for (final i in [0, 836, 37, 1570, 345]) {
      expect(pane.reader.locateMessage(ordinal: i + 1), isTrue);
      await tester.pumpAndSettle();
      expect(
        tester.getTopLeft(text('question-$i')).dy,
        inInclusiveRange(54, 200),
      );
      expect(find.byType(RichText).evaluate().length, lessThan(90));
    }
    final anchor = pane.reader.readBookmark();
    for (var i = 0; i < 8; i++) {
      await pane.show(
        tester,
        session(rows, live: 'streaming ${'a' * (i + 1)}'),
      );
      expect(pane.reader.readBookmark()['id'], anchor['id']);
      expect(pane.reader.readBookmark()['offset'], anchor['offset']);
      expect(pane.reader.readBookmark()['unread'], isTrue);
    }
    expect(pane.reader.unread, isTrue);
    pane.reader.scrollToBottom();
    await tester.pumpAndSettle();
    expect(pane.scroll.position.extentAfter, lessThan(1));
    expect(containsText('streaming '), findsOneWidget);
    expect(pane.reader.readBookmark(), {'v': 1, 'follow': true});
  });

  testWidgets('a file target opens one page and sends its absolute index', (
    tester,
  ) async {
    final pane = Pane();
    final requests = <Json>[];
    pane.fetch = (action, body) async {
      if (action == 'diff') {
        requests.add(body);
        return changes(action, body);
      }
      return {
        'result': {
          'value': {
            'availability': 'available',
            'data': {
              'files': [
                for (var i = 0; i < 67; i++)
                  {'path': 'src/item$i.ts', 'added': 1, 'deleted': 1},
              ],
            },
          },
        },
      };
    };
    await pane.show(tester, session([sample.last]));
    expect(pane.reader.locateEvent(seq: '5', fileIndex: 65), isTrue);
    await tester.pumpAndSettle();
    expect(requests.single, {'seq': '5', 'index': 65});
    expect(text('item65.ts'), findsOneWidget);
    expect(text('item0.ts'), findsNothing);
    expect(text('3 / 3'), findsOneWidget);
  });

  for (final count in [8, 65]) {
    testWidgets(
      'visible loader grows above the same body on every frame ($count turns)',
      (tester) async {
        final pane = Pane();
        final request = Completer<void>();
        var reads = 0;
        pane.load = () {
          reads++;
          return request.future;
        };
        final rows = transcript(count, from: 80);
        await pane.show(tester, {...session(rows, more: true), 'next': '161'});
        expect(reads, 0);
        expect(pane.reader.locateMessage(ordinal: 1), isTrue);
        await tester.pumpAndSettle();
        expect(reads, 0, reason: 'cache and programmatic jumps do not fetch');
        pane.scroll.jumpTo(pane.scroll.position.minScrollExtent);
        await tester.pump();
        await tester.pump();
        expect(reads, 1);
        expect(text('正在加载更早历史…'), findsOneWidget);
        final question = text('question-80');
        final top = tester.getTopLeft(question).dy;
        expect(top, inInclusiveRange(54, 190));
        await tester.pump(const Duration(milliseconds: 100));
        expect(reads, 1);
        request.complete();
        await pane.show(tester, {
          ...session([...transcript(20, from: 60), ...rows], more: true),
          'next': '121',
        }, settle: false);
        for (var frame = 0; frame < 6; frame++) {
          expect(
            tester.getTopLeft(question).dy,
            closeTo(top, .6),
            reason: 'frame $frame',
          );
          await tester.pump(const Duration(milliseconds: 16));
        }
        expect(reads, 1);
        expect(pane.reader.readBookmark()['id'], isNot('older'));
        expect(pane.reader.locateMessage(ordinal: 1), isTrue);
        await tester.pumpAndSettle();
        expect(reads, 1);
        pane.scroll.jumpTo(pane.scroll.position.minScrollExtent);
        await tester.pumpAndSettle();
        expect(
          reads,
          2,
          reason:
              'extent ${pane.scroll.position.extentBefore}, loader ${text('加载更早历史').evaluate().length}',
        );
      },
    );
  }

  for (final expanded in [false, true]) {
    testWidgets(
      'a page joining the leading tool group keeps the text below still, expanded = $expanded',
      (tester) async {
        final pane = Pane();
        final request = Completer<void>();
        var reads = 0;
        pane.load = () {
          reads++;
          return request.future;
        };
        final rows = [sample[2], sample[3], ...transcript(8, from: 4)];
        await pane.show(tester, {...session(rows, more: true), 'next': '3'});
        pane.scroll.jumpTo(pane.scroll.position.minScrollExtent);
        await tester.pump();
        await tester.pump();
        expect(reads, 1);
        if (expanded) {
          await tester.tap(text('1 次读取 · 1 条命令'));
          await tester.pumpAndSettle();
          expect(containsText('read src/position.ts'), findsOneWidget);
        }
        final question = text('question-4');
        final top = tester.getTopLeft(question).dy;
        request.complete();
        await pane.show(tester, {
          ...session([
            {...sample[2], 'callId': 'previous-read', 'cursor': '2'},
            ...rows,
          ], more: true),
          'next': '2',
        }, settle: false);
        for (var frame = 0; frame < 12; frame++) {
          expect(
            tester.getTopLeft(question).dy,
            closeTo(top, .6),
            reason: 'frame $frame',
          );
          await tester.pump(const Duration(milliseconds: 16));
        }
        if (expanded) expect(containsText('node --test'), findsOneWidget);
        expect(
          reads,
          1,
          reason: 'a merged group is not a lost reading position',
        );
      },
    );
  }

  testWidgets(
    'scrolling back down while a page is in flight keeps the new reading position',
    (tester) async {
      final pane = Pane();
      final request = Completer<void>();
      var reads = 0;
      pane.load = () {
        reads++;
        return request.future;
      };
      final rows = transcript(12, from: 20);
      await pane.show(tester, {
        ...session(rows, more: true),
        'next': '41',
      }, width: 390);
      final scroll = pane.scroll;
      scroll.jumpTo(scroll.position.minScrollExtent);
      await tester.pump();
      await tester.pump();
      expect(reads, 1);
      scroll.jumpTo(scroll.position.minScrollExtent + 240);
      await tester.pumpAndSettle();
      final body = text('question-22');
      final top = tester.getTopLeft(body).dy;
      expect(top, inInclusiveRange(50, 600));
      request.complete();
      await pane.show(
        tester,
        session([...transcript(20), ...rows]),
        width: 390,
        settle: false,
      );
      for (var frame = 0; frame < 6; frame++) {
        expect(
          tester.getTopLeft(body).dy,
          closeTo(top, .6),
          reason: 'frame $frame',
        );
        await tester.pump(const Duration(milliseconds: 16));
      }
      expect(reads, 1);
      expect(text('加载更早历史'), findsNothing);
    },
  );

  testWidgets(
    'a new wheel gesture can advance a folded page with no extra height',
    (tester) async {
      final pane = Pane();
      var reads = 0;
      final first = Completer<void>(), second = Completer<void>();
      pane.load = () => ++reads == 1 ? first.future : second.future;
      final rows = [sample[2], sample[3], ...transcript(8, from: 4)];
      await pane.show(tester, {...session(rows, more: true), 'next': '3'});
      pane.scroll.jumpTo(pane.scroll.position.minScrollExtent);
      await tester.pump();
      await tester.pump();
      // SliverList refines its initial minimum after it lays out the button.
      // Start at the measured edge so no wheel movement is left to consume.
      pane.scroll.jumpTo(pane.scroll.position.minScrollExtent);
      await tester.pump();
      expect(pane.scroll.position.extentBefore, 0);
      final body = text('question-4');
      final top = tester.getTopLeft(body).dy;
      Future<void> wheel() async {
        await tester.sendEventToBinding(
          PointerScrollEvent(
            position: tester.getCenter(body),
            scrollDelta: const Offset(0, -80),
          ),
        );
        await tester.pump();
      }

      expect(reads, 1);
      first.complete();
      final later = [
        {...sample[2], 'callId': 'previous-read', 'cursor': '2'},
        ...rows,
      ];
      await pane.show(tester, {...session(later, more: true), 'next': '2'});
      expect(tester.getTopLeft(body).dy, closeTo(top, .6));
      expect(reads, 1, reason: 'idle layout never chains requests');
      expect(pane.scroll.position.extentBefore, 0);
      await wheel();
      expect(tester.getTopLeft(body).dy, closeTo(top, .6));
      await wheel();
      expect(reads, 2, reason: 'a wheel at the boundary has no scroll delta');
      second.complete();
      await pane.show(tester, session([sample.first, ...later]), settle: false);
      for (var frame = 0; frame < 6; frame++) {
        expect(
          tester.getTopLeft(body).dy,
          closeTo(top, .6),
          reason: 'frame $frame',
        );
        await tester.pump(const Duration(milliseconds: 16));
      }
      expect(reads, 2);
      expect(pane.scroll.position.extentBefore, greaterThan(0));
    },
  );

  testWidgets('loading older is single flight and failures remain retryable', (
    tester,
  ) async {
    final pane = Pane();
    var reads = 0;
    final request = Completer<void>();
    pane.load = () {
      reads++;
      return reads == 1 ? request.future : Future<void>.value();
    };
    await pane.show(tester, session(transcript(8), more: true));
    pane.scroll.jumpTo(pane.scroll.position.minScrollExtent);
    await tester.pump();
    await tester.pump();
    expect(text('正在加载更早历史…'), findsOneWidget);
    request.completeError(StateError('private'));
    await tester.pumpAndSettle();
    expect(text('加载失败，重试'), findsOneWidget);
    expect(reads, 1);
    expect(containsText('private'), findsNothing);
    pane.scroll.jumpTo(pane.scroll.position.minScrollExtent + 160);
    await tester.pumpAndSettle();
    pane.scroll.jumpTo(pane.scroll.position.minScrollExtent);
    await tester.pumpAndSettle();
    expect(reads, 1, reason: 'do not automatically retry a failed request');
    await tester.tap(text('加载失败，重试'));
    await tester.pumpAndSettle();
    expect(reads, 2);
    expect(text('加载更早历史'), findsOneWidget);
  });
}
