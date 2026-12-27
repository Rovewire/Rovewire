import 'dart:async';

import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'fixture.dart';
import 'harness.dart';

void main() {
  testWidgets(
    'authorized narrow tree opens Markdown, source, copy and back without losing folders',
    (tester) async {
      final requests = <Json>[];
      String? copied;
      var closes = 0;
      await mountPanel(
        tester,
        panel(
          action: (op, body) {
            expect(op, 'workspace');
            requests.add(body);
            return respond(op, body);
          },
          copy: (path) async {
            copied = path;
          },
          close: () => closes++,
        ),
      );
      expect(requests.single, {
        'action': 'list',
        'path': '',
        'sessionId': 'session-a',
        'hostRef': 'host-local',
        'workspaceId': 'workspace-a',
      });
      expect(find.text('航线规划'), findsOneWidget);
      await tap(tester, find.text('src'));
      expect(find.text('index.ts'), findsOneWidget);
      await tap(tester, find.text('README.md'));
      expect(requests.last['action'], 'preview');
      expect(find.text('沿海航线'), findsOneWidget);
      expect(find.text('灯塔海湾'), findsOneWidget);
      expect(find.text('src'), findsNothing);
      await tap(tester, find.text('查看源码'));
      expect(find.text(markdown), findsOneWidget);
      await tap(tester, find.byTooltip('复制相对路径'));
      expect(copied, 'README.md');
      expect(find.byTooltip('已复制'), findsOneWidget);
      await tap(tester, find.byTooltip('返回文件树'));
      expect(find.text('index.ts'), findsOneWidget);
      await tap(tester, find.text('index.ts'));
      expect(find.text('const value = 42;'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.text('src'), findsOneWidget);
      expect(closes, 0);
      await tap(tester, find.byTooltip('收起工作栏'));
      expect(closes, 1);
      await tester.pumpWidget(const SizedBox());
    },
  );

  testWidgets(
    'wide tree can collapse and restore, identical basenames remain separate and reselecting deduplicates',
    (tester) async {
      var toggles = 0;
      await mountPanel(tester, panel(width: 780, expand: () => toggles++));
      await tap(tester, find.byTooltip('展开工作栏'));
      expect(toggles, 1);
      await tap(tester, find.text('src'));
      await tap(tester, find.text('test'));
      await tap(tester, find.byTooltip('src/index.ts'));
      await tap(tester, find.byTooltip('test/index.ts'));
      expect(find.byTooltip('关闭 src/index.ts'), findsOneWidget);
      expect(find.byTooltip('关闭 test/index.ts'), findsOneWidget);
      expect(find.text('src'), findsNWidgets(2));
      await tap(tester, find.byTooltip('隐藏文件树'));
      expect(find.byType(TextField), findsNothing);
      await tap(tester, find.byTooltip('显示文件树'));
      await tap(tester, find.byTooltip('src/index.ts').last);
      expect(find.byTooltip('关闭 src/index.ts'), findsOneWidget);
      await tap(tester, find.byTooltip('关闭 src/index.ts'));
      expect(find.byTooltip('关闭 src/index.ts'), findsNothing);
      expect(find.byTooltip('关闭 test/index.ts'), findsOneWidget);
    },
  );

  testWidgets(
    'keyboard tree and IME composition do not leak incomplete queries',
    (tester) async {
      final queries = <String>[];
      await mountPanel(
        tester,
        panel(
          action: (op, body) {
            if (body['action'] == 'search') queries.add(body['query']);
            return respond(op, body);
          },
        ),
      );
      final input = find.byType(TextField);
      expect(tester.widget<TextField>(input).autofillHints, isNull);
      expect(
        tester.widget<EditableText>(find.byType(EditableText)).autofillHints,
        isNull,
      );
      await tester.showKeyboard(input);
      tester.testTextInput.updateEditingValue(
        const TextEditingValue(
          text: 'su',
          composing: TextRange(start: 0, end: 2),
        ),
      );
      await tester.pump(const Duration(milliseconds: 200));
      expect(queries, isEmpty);
      await tester.enterText(input, '../no');
      await tester.pumpAndSettle();
      expect(find.text('路径不能包含上级目录 ..'), findsOneWidget);
      await tester.enterText(input, r'src\index');
      await tester.pump(const Duration(milliseconds: 160));
      await tester.pumpAndSettle();
      expect(queries, ['src/index']);
      expect(find.text('index.ts'), findsOneWidget);
      await tap(tester, find.byTooltip('清除筛选'));
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
      await tester.pumpAndSettle();
      expect(find.text('index.ts'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(find.text('const value = 42;'), findsOneWidget);
    },
  );

  testWidgets(
    'offline, invalid binding, and missing browsing grant hide tabs and never read',
    (tester) async {
      var calls = 0, retries = 0;
      for (final data in [
        projection(online: false),
        projection(extra: {'bindingId': 'old'}),
        projection(workspace: {'canBrowseFiles': false}),
      ]) {
        await mountPanel(
          tester,
          panel(
            data: data,
            path: 'hidden.ts',
            action: (op, body) async {
              calls++;
              return {};
            },
            retry: () => retries++,
          ),
        );
        expect(find.textContaining('hidden'), findsNothing);
        expect(find.text('航线规划'), findsNothing);
        expect(find.byType(TextField), findsNothing);
        await tap(tester, find.text('重试'));
      }
      expect(calls, 0);
      expect(retries, 3);
    },
  );

  testWidgets(
    'invalid initial path never reaches preview, traversal entries and mismatched replies stay hidden',
    (tester) async {
      final calls = <Json>[];
      Future<Json> action(String op, Json body) async {
        calls.add(body);
        return body['action'] == 'list'
            ? {
                'entries': [
                  file('safe.md'),
                  file('../ignored'),
                  file('/outside'),
                ],
              }
            : source('wrong', 'unexpected payload');
      }

      await mountPanel(tester, panel(path: '/outside', action: action));
      expect(calls.single['action'], 'list');
      expect(find.text('请使用工作区内的相对路径'), findsOneWidget);
      expect(find.textContaining('outside'), findsNothing);
      await tap(tester, find.text('safe.md'));
      expect(find.text('返回的数据不完整，请重试'), findsOneWidget);
      expect(find.textContaining('unexpected'), findsNothing);
    },
  );

  testWidgets(
    'a single blocked file keeps the authorized tree, grant loss clears every tab',
    (tester) async {
      var attempt = 0;
      await mountPanel(
        tester,
        panel(
          width: 760,
          action: (op, body) async {
            if (body['action'] == 'preview') {
              attempt++;
              if (attempt == 1)
                throw const ClientFailure('preview_unavailable');
              if (attempt == 3)
                return {
                  'status': 'error',
                  'body': {'code': 'grant_denied', 'message': 'private/path'},
                };
            }
            return respond(op, body);
          },
        ),
      );
      await tap(tester, find.text('README.md'));
      expect(find.text('此文件无法预览'), findsOneWidget);
      expect(find.text('routes.json'), findsOneWidget);
      await tap(tester, find.text('重试'));
      expect(find.text('沿海航线'), findsOneWidget);
      await tap(tester, find.text('routes.json'));
      expect(find.text('工作区暂不可用，请检查目录或访问权限'), findsOneWidget);
      for (final name in [
        'README.md',
        '沿海航线',
        'routes.json',
        'private/path',
        'src',
      ]) {
        expect(find.textContaining(name), findsNothing);
      }
    },
  );

  testWidgets(
    'late replies lose to a newer file, service instance or an offline projection',
    (tester) async {
      final a = Completer<Json>(), b = Completer<Json>();
      Future<Json> send(String op, Json body) async {
        if (body['path'] == 'a.md') return a.future;
        if (body['path'] == 'b.md') return b.future;
        return respond(op, body);
      }

      await mountPanel(tester, panel(path: 'a.md', action: send));
      await mountPanel(tester, panel(path: 'README.md', action: send));
      a.complete(source('a.md', 'late payload'));
      await tester.pumpAndSettle();
      expect(find.text('沿海航线'), findsOneWidget);
      expect(find.text('late payload'), findsNothing);
      await mountPanel(tester, panel(path: 'b.md', action: send));
      await mountPanel(
        tester,
        panel(data: projection(status: {...hub.status, 'instance': 'new'})),
      );
      b.completeError(const ClientFailure('grant_denied'));
      await tester.pumpAndSettle();
      expect(find.text('routes.json'), findsOneWidget);
      await mountPanel(tester, panel(data: projection(online: false)));
      expect(find.text('routes.json'), findsNothing);
      expect(find.text('工作区已离线，请检查连接'), findsOneWidget);
    },
  );

  testWidgets(
    'timeout, missing, unsupported binary, large and truncated file feedback are recoverable',
    (tester) async {
      var n = 0;
      await mountPanel(
        tester,
        panel(
          path: 'a.md',
          action: (op, body) async {
            if (body['action'] != 'preview') return respond(op, body);
            return switch (++n) {
              1 => throw TimeoutException('private/path'),
              2 => throw const ClientFailure('not_found'),
              3 => {'path': 'a.md', 'size': 24, 'kind': 'binary'},
              4 => {'path': 'a.md', 'size': 8388608, 'kind': 'large'},
              5 => {
                ...source('a.md', '# clipped'),
                'size': 150000,
                'truncated': true,
              },
              _ => source('a.md', ''),
            };
          },
        ),
      );
      expect(find.text('读取超时，请重试'), findsOneWidget);
      for (final text in [
        '文件已移动或移除',
        '此文件不支持预览',
        '文件过大，无法预览',
        '# clipped',
        '空文件',
      ]) {
        await tap(tester, find.byTooltip('重新读取文件'));
        expect(find.text(text), findsOneWidget);
        if (text == '# clipped')
          expect(find.textContaining('显示前 128 KiB'), findsOneWidget);
      }
    },
  );

  testWidgets(
    'narrow edge swipe returns to the expanded tree without closing the panel',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(390, 844);
      addTearDown(tester.view.reset);
      var closed = false;
      await mountPanel(tester, panel(close: () => closed = true));
      await tap(tester, find.text('src'));
      await tap(tester, find.text('index.ts'));
      expect(find.byTooltip('返回文件树'), findsOneWidget);
      await tester.flingFrom(const Offset(7, 240), const Offset(180, 0), 850);
      await tester.pumpAndSettle();
      expect(find.text('index.ts'), findsNWidgets(2));
      expect(find.byType(TextField), findsOneWidget);
      expect(find.byTooltip('返回文件树'), findsNothing);
      expect(closed, isFalse);
    },
  );
}
