import 'dart:async';

import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/workspace/tree_model.dart';
import 'package:rovewire_ui/src/workspace/workspace.dart';
import 'fixture.dart';
import 'harness.dart';

void main() {
  test(
    'pausing a page preserves completed entries and retires the interrupted response',
    () async {
      final late = Completer<Json>();
      var count = 0;
      final tree = TreeModel(
        (body) async {
          if (body['action'] == 'search') return {'entries': []};
          if (++count == 1)
            return {
              'entries': [file('first')],
              'next': 'page2',
            };
          if (count == 2) return late.future;
          expect(body['cursor'], 'page2');
          return {
            'entries': [file('last')],
          };
        },
        () {},
        (e) => fail('no late failure should be visible'),
      );
      await tree.load();
      final read = tree.activate(tree.lines.last);
      tree.filter('elsewhere');
      await tree.load();
      tree.filter('');
      late.completeError(const ClientFailure('grant_denied'));
      await read;
      expect(tree.lines.map((e) => e.entry?.path), ['first', 'last']);
      expect(count, 3);
    },
  );

  testWidgets(
    'tool suspension preserves search and folder context without accepting a late preview',
    (tester) async {
      final pending = Completer<Json>();
      var files = 0, lists = 0;
      await mountPanel(
        tester,
        panel(
          width: 760,
          action: (op, body) async {
            if (body['action'] == 'preview' && ++files == 1)
              return pending.future;
            if (body['action'] == 'list') lists++;
            return respond(op, body);
          },
        ),
      );
      await tap(tester, find.text('src'));
      await tap(tester, find.text('index.ts'));
      await tap(tester, find.byTooltip('新建标签页'));
      await tap(tester, find.text('上下文'));
      pending.completeError(const ClientFailure('grant_denied'));
      await tester.pumpAndSettle();
      expect(find.text('当前会话'), findsOneWidget);
      await tap(tester, find.byTooltip('关闭 上下文'));
      expect(find.text('const value = 42;'), findsOneWidget);
      expect(find.byTooltip('src/index.ts'), findsAtLeastNWidgets(2));
      expect(files, 2);
      expect(lists, 2);
    },
  );

  testWidgets(
    'rechecking a denied mount shows no old path and requires a fresh successful root reply',
    (tester) async {
      final recheck = Completer<Json>();
      var seen = 0;
      final actions = <String>[];
      await mountPanel(
        tester,
        panel(
          width: 740,
          action: (op, body) async {
            actions.add(string(body['action']));
            if (body['action'] == 'preview')
              throw const ClientFailure('grant_denied');
            if (++seen == 1)
              return {
                'entries': [file('prior.md')],
              };
            return recheck.future;
          },
        ),
      );
      await tap(tester, find.text('prior.md'));
      expect(find.textContaining('prior.md'), findsNothing);
      await tap(tester, find.text('重试'));
      expect(find.text('正在核对访问权限…'), findsOneWidget);
      expect(find.text('航线规划'), findsNothing);
      recheck.complete({
        'entries': [file('new.md')],
      });
      await tester.pumpAndSettle();
      expect(find.text('new.md'), findsOneWidget);
      expect(find.textContaining('prior.md'), findsNothing);
      expect(actions, ['list', 'preview', 'list']);
    },
  );

  testWidgets(
    'tree pages are built lazily, cursor moves to newly loaded items and refresh rechecks opened folders',
    (tester) async {
      int pages = 0;
      await mountPanel(
        tester,
        panel(
          action: (op, body) async {
            if (body['action'] != 'list' || body['path'] != '')
              return respond(op, body);
            pages++;
            if (body['cursor'] != null)
              return {
                'entries': [file('last.txt')],
                'partial': true,
              };
            return {
              'entries': [
                dir('src'),
                for (var i = 0; i < 99; i++) file('line-$i'),
              ],
              'next': '100.abc',
            };
          },
        ),
      );
      await tap(tester, find.text('src'));
      expect(find.text('index.ts'), findsOneWidget);
      expect(find.text('line-98'), findsNothing);
      await tester.sendKeyEvent(LogicalKeyboardKey.end);
      await tester.pumpAndSettle();
      await tap(tester, find.text('加载更多'));
      await tester.sendKeyEvent(LogicalKeyboardKey.end);
      await tester.pumpAndSettle();
      expect(find.text('last.txt'), findsOneWidget);
      expect(find.text('仅显示部分内容'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.home);
      await tester.pumpAndSettle();
      await tap(tester, find.byTooltip('刷新'));
      expect(find.text('index.ts'), findsOneWidget);
      expect(pages, 3);
    },
  );

  testWidgets(
    'tab navigation handles arrows, Home, End and Delete without opening duplicate paths',
    (tester) async {
      await mountPanel(tester, panel(width: 760));
      await tap(tester, find.text('README.md'));
      await tap(tester, find.text('routes.json'));
      await tap(tester, find.byTooltip('routes.json').first);
      await tester.sendKeyEvent(LogicalKeyboardKey.home);
      await tester.pumpAndSettle();
      expect(find.text('沿海航线'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
      await tester.pumpAndSettle();
      expect(find.text('const value = 42;'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowLeft);
      await tester.pumpAndSettle();
      expect(find.text('沿海航线'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.end);
      await tester.pumpAndSettle();
      expect(find.text('const value = 42;'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.delete);
      await tester.pumpAndSettle();
      expect(find.byTooltip('关闭 routes.json'), findsNothing);
      expect(find.text('沿海航线'), findsOneWidget);
    },
  );

  testWidgets(
    'while a diff is pending a same-key capability downgrade clears both the result and the action',
    (tester) async {
      final pending = Completer<Json>();
      var attempts = 0;
      Future<Json> read(String op, Json body) async {
        if (body['action'] == 'summary') return summary();
        attempts++;
        return pending.future;
      }

      Widget view(bool enabled) => panel(
        tab: WorkspaceTab.changes,
        action: read,
        data: projection(
          rows: [event('t')],
          operations: {
            'changes.diff': {'enabled': enabled},
          },
        ),
      );
      await mountPanel(tester, view(true));
      await tap(tester, find.text('position.ts'));
      await mountPanel(tester, view(false));
      pending.complete(diff());
      await tester.pumpAndSettle();
      await tap(tester, find.text('position.ts'));
      expect(attempts, 1);
      expect(find.text('仅提供摘要'), findsNWidgets(2));
      expect(find.textContaining('anchor ??'), findsNothing);
    },
  );

  testWidgets(
    'Markdown preview is selectable and embeds never fetch or open a workspace file',
    (tester) async {
      final calls = <Json>[];
      const text =
          '# Guide\n\n**caption** and ![diagram](https://invalid.example/a.png)\n\n> quote\n\n|key|value|\n|---|---|\n|one|two|\n\n~~~ts\nlet a = 1;\n~~~';
      await mountPanel(
        tester,
        panel(
          path: 'guide.md',
          action: (op, body) async {
            calls.add(body);
            return body['action'] == 'preview'
                ? source('guide.md', text)
                : {'entries': []};
          },
        ),
      );
      expect(find.text('caption and diagram'), findsOneWidget);
      expect(find.text('quote'), findsOneWidget);
      expect(find.text('two'), findsOneWidget);
      expect(find.byType(Image), findsNothing);
      expect(find.byType(SelectionArea), findsWidgets);
      expect(calls.length, 2);
    },
  );

  testWidgets(
    'after denial only a verified fresh summary restores changes and context',
    (tester) async {
      for (final tab in [WorkspaceTab.changes, WorkspaceTab.context]) {
        final fresh = Completer<Json>();
        int summaries = 0;
        await mountPanel(
          tester,
          panel(
            tab: tab,
            data: projection(
              extra: {'viewId': tab.name},
              rows: [event('v')],
              workspace: {'canBrowseFiles': false},
            ),
            action: (op, body) async {
              expect(op, 'changes');
              expect(body['seq'], 'v');
              if (body['action'] == 'diff')
                throw const ClientFailure('grant_denied');
              return switch (++summaries) {
                1 => summary(),
                2 => result({'turn_id': 'retired', 'files': []}),
                _ => fresh.future,
              };
            },
          ),
        );
        await tap(tester, find.text('position.ts'));
        expect(find.text('position.test.ts'), findsNothing);
        expect(find.text('当前会话'), findsNothing);
        await tap(tester, find.text('重试'));
        expect(find.byTooltip('新建标签页'), findsNothing);
        await tap(tester, find.text('重试'));
        expect(find.text('正在核对访问权限…'), findsOneWidget);
        expect(find.text('position.ts'), findsNothing);
        expect(find.text('当前会话'), findsNothing);
        fresh.complete(
          summary(
            files: [
              {'path': 'fresh.dart', 'file_id': 'new'},
            ],
          ),
        );
        await tester.pumpAndSettle();
        expect(find.text('fresh.dart'), findsOneWidget);
        expect(find.text('position.ts'), findsNothing);
        expect(summaries, 3);
      }
    },
  );

  testWidgets('a retired diff error cannot revoke its replacement', (
    tester,
  ) async {
    final old = Completer<Json>();
    int reads = 0;
    await mountPanel(
      tester,
      panel(
        tab: WorkspaceTab.changes,
        data: projection(rows: [event('v')]),
        action: (op, body) async {
          if (body['action'] == 'summary') return summary();
          if (++reads == 1) return old.future;
          return diff();
        },
      ),
    );
    await tap(tester, find.text('position.ts'));
    await tap(tester, find.text('position.ts'));
    await tap(tester, find.text('position.ts'));
    expect(find.textContaining('anchor ??'), findsOneWidget);
    old.completeError(const ClientFailure('permission_denied'));
    await tester.pumpAndSettle();
    expect(find.textContaining('anchor ??'), findsOneWidget);
    expect(find.text('position.ts'), findsOneWidget);
    expect(reads, 2);
  });
}
