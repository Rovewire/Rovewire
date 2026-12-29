import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'view_test.dart' show Pane, session, text, containsText;

void main() {
  final tail = find.byKey(const ValueKey('stream-tail'));
  for (final width in [390.0, 1440.0]) {
    testWidgets(
      'live text is immediately selectable without a placeholder or an extra line at $width',
      (tester) async {
        final pane = Pane();
        final rows = <Json>[
          {'cursor': '1', 'kind': 'user', 'text': '提问'},
        ];
        Future<void> frame(String value, {bool reduced = false}) => pane.show(
          tester,
          session(rows, live: value),
          width: width,
          reduced: reduced,
          dark: width < 500,
          settle: false,
        );
        await frame('开');
        expect(text('开'), findsOneWidget);
        expect(tail, findsOneWidget);
        var message = '开始';
        for (final chunk in ['看', '这条', '消息', '👩🏽‍💻', '。', '下一句。' * 9]) {
          message += chunk;
          await frame(message);
          expect(text(message), findsOneWidget);
          await tester.pump(const Duration(milliseconds: 16));
        }
        final height = tester.getSize(text(message)).height;
        await tester.pumpAndSettle();
        expect(tester.getSize(text(message)).height, height);
        await frame('已经修正', reduced: true);
        expect(text('已经修正'), findsOneWidget);
        expect(text(message), findsNothing);
        await frame(message, reduced: true);
        await pane.show(
          tester,
          session([
            ...rows,
            {'cursor': '2', 'kind': 'assistant', 'text': message},
          ]),
          width: width,
        );
        expect(tail, findsNothing);
        expect(text(message), findsOneWidget);
        expect(tester.getSize(text(message)).height, height);
        expect(tester.takeException(), isNull);
      },
    );
  }

  testWidgets(
    'one writing edge follows tool and Markdown boundaries and is retired on switching',
    (tester) async {
      final pane = Pane();
      final live = {
        ...session([], live: 'reply'),
        'drafts': [
          {'kind': 'text', 'text': '检查文件', 'order': '1', 'block_id': 'first'},
          {'kind': 'text', 'text': '- 已检查', 'order': '3', 'block_id': 'last'},
        ],
        'liveTools': [
          {
            'name': 'read',
            'status': 'completed',
            'callId': 'one',
            'order': '2',
          },
        ],
      };
      await pane.show(tester, live);
      expect(text('检查文件'), findsOneWidget);
      expect(text('已检查'), findsOneWidget);
      expect(tail, findsOneWidget);
      await pane.show(tester, session([], live: '~~~dart\nint main'));
      expect(containsText('main'), findsOneWidget);
      expect(tail, findsOneWidget);
      await pane.show(
        tester,
        session([], live: '~~~dart\nint main() => 1;\n~~~'),
      );
      expect(tail, findsNothing);
      await pane.show(
        tester,
        session([], live: '旧会话'),
        reduced: false,
        settle: false,
      );
      await pane.show(
        tester,
        session([], live: '旧会话尾部'),
        reduced: false,
        settle: false,
      );
      await pane.show(tester, session([], key: 'other'));
      expect(tail, findsNothing);
      expect(containsText('旧会话'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );
}
