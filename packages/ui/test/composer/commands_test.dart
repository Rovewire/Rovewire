import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/composer/panels.dart';
import 'package:rovewire_ui/src/core/json.dart';

import 'fixtures.dart';
import 'harness.dart';

void main() {
  testWidgets(
    'a cold command directory differs from an empty one and recovers on reopen',
    (t) async {
      final h = Harness(t);
      var ready = false;
      h.handler = (op, body) async {
        if (op != 'candidates') return accepted;
        if (!ready) throw const FormatException('directory unavailable');
        return {'supported': true, 'candidates': []};
      };
      await h.render();
      await h.type('/');
      expect(find.text('命令目录暂时不可用，请重新输入 /。'), findsOneWidget);
      expect(find.text('当前 Agent 暂无可用命令。'), findsNothing);
      await h.type('/review local');
      await h.tap(h.send);
      expect(h.controller.text, '/review local');
      expect(h.writes, isEmpty);

      ready = true;
      await h.type('');
      await h.type('/');
      expect(find.text('当前 Agent 暂无可用命令。'), findsOneWidget);
      expect(find.text('命令目录暂时不可用，请重新输入 /。'), findsNothing);
      expect(h.writes, isEmpty);
    },
  );

  testWidgets(
    'an unknown slash keeps its arguments without dispatching a similar command or chat',
    (t) async {
      final h = Harness(t);
      h.handler = (op, body) async => op == 'candidates'
          ? {
              'supported': true,
              'candidates': [
                {'id': '/review'},
                {'id': 'review-all'},
              ],
            }
          : accepted;
      await h.render();
      const draft = '/reviews 仅审查变更';
      await h.type(draft);
      await t.sendKeyEvent(LogicalKeyboardKey.enter);
      await t.pumpAndSettle();
      expect(h.controller.text, draft);
      expect(h.writes, isEmpty);
      await h.tap(h.send);
      expect(h.controller.text, draft);
      expect(h.writes, isEmpty);
      expect(find.text('当前 Agent 未提供此命令，草稿已保留。'), findsOneWidget);

      await h.type('/review 仅审查变更');
      await h.tap(h.send);
      expect(h.writes.single.op, 'command');
      expect(h.writes.single.body, {
        'commandId': '/review',
        'arguments': '仅审查变更',
      });
    },
  );

  testWidgets(
    'native commands read every page once, filter locally and wrap to a distant row',
    (t) async {
      final h = Harness(t)
        ..agentLabel = 'Pi'
        ..size = const Size(390, 611);
      h.handler = (op, body) async {
        if (op != 'candidates') return accepted;
        final offset = int.parse(string(body['page'], '0'));
        return {
          'supported': true,
          'candidates': [
            for (var i = offset; i < offset + 100; i++)
              {
                'kind': 'command',
                'id': 'skill:check-$i',
                'description': '分区 $i',
              },
            if (offset == 200) ...[
              {'id': 'skill:check-1'},
              {'id': '/review', 'label': '/review', 'description': '审查变更'},
            ],
          ],
          if (offset < 200) ...{'hasMore': true, 'next': '${offset + 100}'},
        };
      };
      await h.render();
      await h.type('/');
      expect(h.calls.map((call) => call.body['page']), [null, '100', '200']);
      expect(
        h.calls.every(
          (c) => c.body['query'] == '' && c.body['kind'] == 'command',
        ),
        isTrue,
      );
      expect(find.text('Pi 命令 · 301'), findsOneWidget);
      expect(find.byType(PanelRow).evaluate().length, inInclusiveRange(1, 32));
      expect(find.text('/review'), findsNothing);
      await t.sendKeyEvent(LogicalKeyboardKey.arrowUp);
      await t.pumpAndSettle();
      expect(find.text('/review').hitTestable(), findsOneWidget);
      expect(find.text('//review'), findsNothing);
      await h.type('/审查');
      expect(find.text('/review'), findsOneWidget);
      await h.type('/ski');
      expect(find.text('/skill:check-0'), findsOneWidget);
      await h.type('/review');
      expect(h.calls, hasLength(3));
      await t.sendKeyEvent(LogicalKeyboardKey.tab);
      await t.pumpAndSettle();
      expect(h.controller.text, '/review ');
      await h.type('地图');
      await h.tap(find.byTooltip('执行命令'));
      expect(h.writes.single.op, 'command');
      expect(h.writes.single.body, {'commandId': '/review', 'arguments': '地图'});
    },
  );

  testWidgets(
    'rapid input shares a fetch, reopening and switching re-read the Agent inventory',
    (t) async {
      final h = Harness(t);
      final inventory = Completer<Json>();
      h.handler = (_, _) => inventory.future;
      await h.render();
      await h.type('/');
      await h.type('/d');
      await h.type('/di');
      expect(h.calls.length, 1);
      inventory.complete({
        'supported': true,
        'candidates': [
          {'id': 'diag'},
          {'id': 'review'},
        ],
      });
      await t.pumpAndSettle();
      expect(find.text('/diag'), findsOneWidget);
      expect(find.text('/review'), findsNothing);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      h.handler = (op, body) async => op == 'candidates'
          ? {
              'supported': true,
              'candidates': [
                {'id': 'diag'},
                {'id': 'other'},
              ],
            }
          : accepted;
      await h.type('/');
      expect(find.text('/other'), findsOneWidget);
      expect(h.calls.length, 2);
      await h.click('/diag');
      expect(h.writes, isEmpty);
      await h.tap(find.byTooltip('执行命令'));
      expect(h.writes.single.body, {'commandId': 'diag', 'arguments': ''});
      final old = Completer<Json>();
      h.handler = (_, _) => old.future;
      await h.type('/');
      h.raw = session(key: 'another');
      await h.render();
      final requests = h.calls.length;
      old.complete({
        'supported': true,
        'hasMore': true,
        'next': 'p2',
        'candidates': [
          {'id': 'previous'},
        ],
      });
      await t.pumpAndSettle();
      expect(h.calls.length, requests);
      expect(find.text('/previous'), findsNothing);
      expect(h.writes, hasLength(1));
    },
  );

  testWidgets(
    'a cyclic cursor cannot leak a partial menu or dispatch a guessed command',
    (t) async {
      final h = Harness(t);
      h.handler = (_, _) async => {
        'supported': true,
        'candidates': [
          {'id': 'stale'},
        ],
        'hasMore': true,
        'next': 'same',
      };
      await h.render();
      await h.type('/');
      expect(h.calls.length, 2);
      expect(find.text('/stale'), findsNothing);
      expect(find.textContaining('命令目录暂时不可用'), findsOneWidget);
      await h.type('/stale test');
      await h.tap(h.send);
      expect(h.writes, isEmpty);
      expect(h.controller.text, '/stale test');
    },
  );

  testWidgets(
    'pasted names use the longest native ID across pages, never a workbench alias',
    (t) async {
      final h = Harness(t);
      h.handler = (op, body) async => op == 'candidates'
          ? {
              'supported': true,
              if (body['page'] == null) ...{
                'candidates': [
                  {'id': 'pr'},
                ],
                'hasMore': true,
                'next': 'two',
              } else
                'candidates': [
                  {'id': 'pr review'},
                ],
            }
          : accepted;
      await h.render();
      await h.type('/pr review 14');
      await h.tap(h.send);
      expect(h.writes.single.body, {
        'commandId': 'pr review',
        'arguments': '14',
      });
    },
  );

  testWidgets(
    'no published command capability gives an honest state, never a fallback',
    (t) async {
      final h = Harness(
        t,
        snapshot: session(
          operations: {
            'input.candidates': {'enabled': false},
            'context.compact': {'enabled': true},
          },
        ),
      );
      await h.render();
      await h.type('/');
      expect(find.text('当前 Agent 未提供斜杠命令目录。'), findsOneWidget);
      expect(find.text('/compact'), findsNothing);
      expect(find.text('/clear-draft'), findsNothing);
      expect(h.calls, isEmpty);
      await h.type('/clear-draft');
      await h.tap(h.send);
      expect(h.controller.text, '/clear-draft');
      expect(h.writes, isEmpty);
    },
  );
}
