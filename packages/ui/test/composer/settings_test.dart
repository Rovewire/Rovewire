import 'dart:async';

import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';

import 'fixtures.dart';
import 'harness.dart';

const other = {
  'provider_id': 'demo',
  'model_id': 'Harbor',
  'available': true,
  'efforts': ['low', 'high'],
};
final model = find.byTooltip('模型 · Atlas 3 · 思考 中');
final permission = find.byTooltip('权限预设 · 允许编辑工作区');

void main() {
  const d1 = {
    'provider_id': 'd1',
    'model_id': 'deepseek-v4.1-flash-1214',
    'label': 'DeepSeek V4.1 Flash',
    'available': true,
    'efforts': ['low', 'high', 'max'],
  };
  Json dsh({bool running = false, String? level}) => session(
    running: running,
    operations: {
      for (final op in ['model.select', 'reasoning.select'])
        op: {
          'enabled': true,
          'scopes': ['session_and_host_default'],
        },
    },
    patch: {
      'model': d1,
      'host': 'dsh',
      'thinkingLevel': level,
      'scopeEffect': 'session_and_host_default',
    },
  );

  testWidgets(
    'model suffix stays beside the name and never inherits a pending choice',
    (tester) async {
      final h = Harness(tester, snapshot: dsh(level: 'high'));
      for (final width in [1200.0, 390.0, 320.0]) {
        h.size = Size(width, 760);
        h.raw = {
          ...dsh(level: 'high'),
          'pendingSettings': {'model': d1, 'effort': 'max'},
        };
        await h.render();
        final name = find.text('DeepSeek V4.1 Flash');
        final level = find.byKey(const ValueKey('model-effort'));
        expect(tester.widget<Text>(level).data, '高');
        expect(
          tester.getRect(level).left - tester.getRect(name).right,
          closeTo(5, .1),
        );
        expect(
          tester.getCenter(level).dy,
          closeTo(tester.getCenter(name).dy, .5),
        );
      }
      expect(h.calls, isEmpty);
    },
  );

  testWidgets(
    'an unpaged lookup is bound to the selected provider and runs once',
    (tester) async {
      final h = Harness(
        tester,
        snapshot: {
          ...dsh(),
          'model': {'provider_id': 'd1', 'model_id': d1['model_id']},
        },
      );
      final catalog = Completer<Json>();
      h.handler = (op, body) => catalog.future;
      await h.render();
      await h.render();
      expect(h.calls.map((c) => c.op), ['reasoning']);
      h.raw = dsh(level: 'low');
      await h.render();
      catalog.complete({
        'result': {'model': d1, 'efforts': d1['efforts']},
      });
      await tester.pumpAndSettle();
      expect(
        tester.widget<Text>(find.byKey(const ValueKey('model-effort'))).data,
        '低',
      );
      h.raw = {
        ...dsh(),
        'model': {'provider_id': 'd1', 'model_id': d1['model_id']},
      };
      await h.render();
      await tester.pumpAndSettle();
      expect(
        tester.widget<Text>(find.byKey(const ValueKey('model-effort'))).data,
        '默认',
      );
      expect(h.writes, isEmpty);
    },
  );

  testWidgets(
    'DSH exposes actual efforts read-only while running, even beyond the first page',
    (tester) async {
      final h = Harness(tester, snapshot: dsh(running: true))
        ..agentLabel = 'DSH';
      h.handler = (op, body) async => {
        'result': op == 'reasoning'
            ? {'model': d1, 'efforts': d1['efforts']}
            : {
                'models': [other],
                'has_more': true,
                'next': '64',
              },
      };
      await h.render();
      expect(find.text('默认'), findsOneWidget);
      await h.tap(find.byTooltip('模型 · DeepSeek V4.1 Flash · 思考 提供商默认'));
      expect(find.text('思考等级'), findsNothing);
      await h.click('d1');
      expect(find.text('当前使用提供商默认值'), findsOneWidget);
      expect(h.calls.map((c) => c.op), ['models', 'reasoning']);
      for (final label in ['回合结束后可切换。', '思考等级', '低', '高', '最高']) {
        expect(find.text(label), findsOneWidget);
      }
      expect(find.text('中'), findsNothing);
      expect(find.text('加载更多模型'), findsNothing);
      await h.click('最高');
      expect(h.writes, isEmpty);
      expect(find.text('切换并设为默认'), findsNothing);
    },
  );

  testWidgets(
    'DSH changes only the requested native effort with explicit host scope and reopens the actual value',
    (tester) async {
      final h = Harness(tester, snapshot: dsh())..agentLabel = 'DSH';
      h.handler = (op, body) async => body['action'] == 'catalog'
          ? {
              'result': {
                'models': [other, d1],
              },
            }
          : {...accepted, 'snapshot': dsh(level: 'max')};
      await h.render();
      await h.tap(find.byTooltip('模型 · DeepSeek V4.1 Flash · 思考 提供商默认'));
      expect(find.text('思考等级'), findsNothing);
      expect(find.text('demo'), findsOneWidget);
      await h.click('d1');
      await h.click('最高');
      expect(find.text('同时更改默认思考等级？'), findsOneWidget);
      expect(h.writes, isEmpty);
      await h.click('切换并设为默认');
      expect(h.writes.single.op, 'reasoning');
      expect(h.writes.single.body, {
        'action': 'select',
        'scope': 'session_and_host_default',
        'confirm': true,
        'model': {'provider_id': 'd1', 'model_id': 'deepseek-v4.1-flash-1214'},
        'effort': 'max',
      });
      h.raw = dsh(level: 'max');
      await h.render();
      await h.tap(find.byTooltip('模型 · DeepSeek V4.1 Flash · 思考 最高'));
      expect(find.text('d1'), findsOneWidget);
      expect(find.text('思考：最高'), findsNothing);
    },
  );

  testWidgets(
    'timeline model recovery opens and focuses a single catalog without a write',
    (tester) async {
      final h = Harness(tester);
      h.handler = (_, _) async => {
        'result': {
          'models': [atlas, other],
        },
      };
      await h.render();
      await h.type('未发送，不重试');
      final opener = h.composerKey.currentState!;
      final snapshot = opener.widget.data;
      expect(snapshot.canSwitchModel, isTrue);
      expect(opener.openModelPicker(expectedBinding: snapshot.binding), isTrue);
      expect(opener.openModelPicker(), isTrue);
      await tester.pumpAndSettle();
      expect(h.calls.single.op, 'models');
      expect(h.calls.single.body, {'action': 'catalog'});
      expect(h.focus.hasFocus, isFalse);
      expect(
        FocusScope.of(tester.element(find.text('Harbor'))).hasFocus,
        isTrue,
      );
      expect(opener.openModelPicker(), isTrue);
      await tester.pumpAndSettle();
      expect(h.calls.length, 1);
      await tester.sendKeyEvent(LogicalKeyboardKey.home);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
      await tester.pumpAndSettle();
      expect(find.text('思考等级'), findsOneWidget);
      h.raw = session(key: 'b');
      await h.render();
      expect(find.text('Harbor'), findsNothing);
      expect(
        opener.openModelPicker(expectedBinding: snapshot.binding),
        isFalse,
      );
      expect(h.calls.length, 1);
      expect(h.controller.text, '未发送，不重试');
      expect(h.writes, isEmpty);
      await tester.pumpWidget(const SizedBox.shrink());
      expect(opener.openModelPicker(), isFalse);
    },
  );

  testWidgets(
    'timeline model recovery requires an editable idle session and a live model grant',
    (tester) async {
      final h = Harness(tester);
      for (final data in [
        session(mode: 'read'),
        session(running: true),
        session(patch: {'occupancy': 'external_locked'}),
        session(
          operations: {
            'model.list': {'enabled': false},
          },
        ),
        session(
          operations: {
            'model.select': {'enabled': false},
          },
        ),
        session(
          operations: {
            'model.select': {'enabled': true, 'scopes': []},
          },
        ),
      ]) {
        h.raw = data;
        await h.render();
        final opener = h.composerKey.currentState!;
        expect(opener.widget.data.canSwitchModel, isFalse);
        expect(opener.openModelPicker(), isFalse);
      }
      h
        ..raw = session()
        ..busy = true;
      await h.render();
      expect(h.composerKey.currentState!.openModelPicker(), isFalse);
      h
        ..busy = false
        ..connected = false;
      await h.render();
      expect(h.composerKey.currentState!.openModelPicker(), isFalse);
      h.connected = true;
      await h.render();
      await tester.showKeyboard(h.input);
      tester.testTextInput.updateEditingValue(
        const TextEditingValue(
          text: 'zh',
          selection: TextSelection.collapsed(offset: 2),
          composing: TextRange(start: 0, end: 2),
        ),
      );
      await tester.pumpAndSettle();
      expect(h.composerKey.currentState!.openModelPicker(), isFalse);
      expect(h.calls, isEmpty);
    },
  );

  testWidgets(
    'known provider marks follow both themes on the composer surface',
    (tester) async {
      final h = Harness(
        tester,
        snapshot: session(
          patch: {
            'model': {...atlas, 'provider_id': 'codex'},
          },
        ),
      );
      Color? previous;
      for (final dark in [false, true]) {
        h.dark = dark;
        await h.render();
        final mark = tester.widget<AgentBadge>(find.byType(AgentBadge));
        expect(mark.label, 'codex');
        expect(mark.avatar, isFalse);
        expect(mark.surface, tester.element(h.box).rw.composer);
        expect(mark.surface, isNot(previous));
        previous = mark.surface;
      }
      expect(h.writes, isEmpty);
    },
  );

  testWidgets(
    'permission scope is session-only and a late directory loses its authority',
    (tester) async {
      final h = Harness(tester);
      h.handler = (op, payload) async => payload['action'] == 'catalog'
          ? {
              'result': {'value': policy},
            }
          : {
              ...accepted,
              'snapshot': session(
                patch: {
                  'pendingSettings': {'presetId': 'read-only'},
                },
              ),
            };
      await h.render();
      await h.tap(permission);
      expect(h.calls.single.body, {'action': 'catalog'});
      final current = find.text('允许编辑工作区').last;
      expect(
        tester.widget<Text>(current).style?.color,
        tester.element(current).rw.accentBright,
      );
      await h.tap(current);
      expect(h.writes, isEmpty);
      await h.click('完全访问');
      expect(h.writes, isEmpty);
      await h.click('只读');
      expect(h.writes.single.op, 'permissions');
      expect(h.writes.single.body, {
        'action': 'select',
        'scope': 'session',
        'confirm': true,
        'id': 'read-only',
      });
      final late = Completer<Json>();
      h.handler = (_, _) => late.future;
      await h.tap(permission);
      h.raw = session(
        operations: {
          'permission.select': {'enabled': false},
        },
      );
      await h.render();
      late.complete({
        'result': {'value': policy},
      });
      await tester.pumpAndSettle();
      expect(find.text('只读'), findsNothing);
      expect(h.writes.length, 1);
    },
  );

  testWidgets(
    'model pagination, host-wide warning and two-step selection use the new readback',
    (tester) async {
      const operations = {
        'model.select': {
          'enabled': true,
          'scopes': ['session_and_host_default'],
        },
      };
      Json snapshot(Json patch) => session(
        operations: operations,
        patch: {'scopeEffect': 'session_and_host_default', ...patch},
      );
      final h = Harness(tester, snapshot: snapshot({}));
      h.handler = (op, payload) async {
        if (payload['action'] == 'catalog') {
          return {
            'result': payload['page'] == null
                ? {
                    'models': [atlas],
                    'has_more': true,
                    'next': 'page-2',
                  }
                : {
                    'models': [atlas, other],
                    'has_more': true,
                    'next': 'page-2',
                  },
          };
        }
        return {
          ...accepted,
          'snapshot': snapshot({
            'pendingSettings': {
              'model': other,
              if (op == 'reasoning') 'effort': 'high',
            },
          }),
        };
      };
      await h.render();
      await h.tap(model);
      await h.click('加载更多模型');
      expect(h.calls.last.body, {'action': 'catalog', 'page': 'page-2'});
      expect(find.text('加载更多模型'), findsNothing);
      await h.click('Harbor');
      await h.click('高');
      expect(h.writes, isEmpty);
      expect(find.textContaining('新会话'), findsOneWidget);
      await h.click('取消');
      expect(h.writes, isEmpty);
      await h.tap(model);
      await h.click('加载更多模型');
      await h.click('Harbor');
      await h.click('高');
      await h.click('切换并设为默认');
      expect(h.writes.map((call) => call.op), ['models', 'reasoning']);
      final target = {'provider_id': 'demo', 'model_id': 'Harbor'};
      expect(h.writes.first.body, {
        'action': 'select',
        'model': target,
        'scope': 'session_and_host_default',
        'confirm': true,
      });
      expect(h.writes.last.body, {
        'action': 'select',
        'model': target,
        'scope': 'session',
        'confirm': true,
        'effort': 'high',
      });
    },
  );

  testWidgets(
    'a dependent effort waits for the owner to release its model write',
    (tester) async {
      final h = Harness(tester);
      final first = Completer<Json>();
      h.handler = (op, payload) async {
        if (payload['action'] == 'catalog')
          return {
            'result': {
              'models': [atlas, other],
            },
          };
        if (op == 'models') return first.future;
        return {
          ...accepted,
          'snapshot': session(patch: {'model': other, 'thinkingLevel': 'high'}),
        };
      };
      await h.render();
      await h.tap(model);
      await h.click('Harbor');
      await h.click('高');
      h.busy = true;
      await h.render();
      expect(h.writes.single.op, 'models');
      h
        ..busy = false
        ..raw = session(patch: {'model': other});
      first.complete({...accepted, 'snapshot': h.raw});
      await tester.idle();
      expect(h.writes.length, 1);
      await h.render();
      expect(h.writes.map((write) => write.op), ['models', 'reasoning']);
      expect(h.writes.last.body['effort'], 'high');
    },
  );

  testWidgets(
    'a revoked effort grant between settings prevents the second action',
    (tester) async {
      final h = Harness(tester);
      final first = Completer<Json>();
      h.handler = (op, payload) async => payload['action'] == 'catalog'
          ? {
              'result': {
                'models': [atlas, other],
              },
            }
          : first.future;
      await h.render();
      await h.tap(model);
      await h.click('Harbor');
      await h.click('高');
      h.raw = session(
        patch: {'model': other},
        operations: {
          'reasoning.select': {'enabled': false},
        },
      );
      first.complete({
        ...accepted,
        'snapshot': session(patch: {'model': other}),
      });
      await tester.idle();
      await h.render();
      expect(h.writes.single.op, 'models');
      expect(find.textContaining('未更改思考等级'), findsOneWidget);
    },
  );

  testWidgets(
    'an unconfirmed model or changed provider blocks the second write',
    (tester) async {
      final h = Harness(tester);
      h.handler = (op, payload) async => payload['action'] == 'catalog'
          ? {
              'result': {
                'models': [atlas, other],
              },
            }
          : {
              ...accepted,
              'snapshot': session(
                patch: {
                  'model': {...other, 'provider_id': 'different'},
                },
              ),
            };
      await h.render();
      await h.tap(model);
      await h.click('Harbor');
      await h.click('高');
      expect(h.writes.single.op, 'models');
      expect(find.textContaining('尚未确认'), findsOneWidget);
    },
  );

  testWidgets(
    'reasoning-only menus preserve a new native ID and refresh the directory on reopen',
    (tester) async {
      const level = 'custom-Deep-v2';
      Json state(String value) => session(
        operations: {
          'model.select': {'enabled': false},
        },
        patch: {'thinkingLevel': value},
      );
      final h = Harness(tester, snapshot: state('medium'));
      var levels = ['medium', level];
      h.handler = (op, body) async => body['action'] == 'catalog'
          ? {
              'result': {
                'model': atlas,
                'current': h.raw['thinkingLevel'],
                'efforts': levels,
              },
            }
          : {...accepted, 'snapshot': state(level)};
      await h.render();
      await h.tap(model);
      await h.click(level);
      expect(h.writes.single.op, 'reasoning');
      expect(h.writes.single.body['effort'], level);
      expect(h.writes.single.body['scope'], 'session');
      h.raw = state(level);
      levels = [level, 'custom-Light-v3'];
      await h.render();
      await h.tap(find.byTooltip('模型 · Atlas 3 · 思考 $level'));
      expect(find.text('中'), findsNothing);
      expect(find.text('custom-Light-v3'), findsOneWidget);
      expect(h.writes, hasLength(1));
    },
  );

  testWidgets('reasoning-only grants cannot select another model', (
    tester,
  ) async {
    final h = Harness(
      tester,
      snapshot: session(
        operations: {
          'model.select': {'enabled': false},
        },
      ),
    );
    h.handler = (op, payload) async => payload['action'] == 'catalog'
        ? {
            'result': {
              'model': atlas,
              'current': 'medium',
              'efforts': ['low', 'medium', 'high'],
            },
          }
        : {
            ...accepted,
            'snapshot': session(patch: {'thinkingLevel': 'high'}),
          };
    await h.render();
    await h.tap(model);
    expect(h.calls.single.op, 'reasoning');
    await h.click('高');
    expect(h.writes.single.op, 'reasoning');
    expect(h.writes.single.body['effort'], 'high');
  });

  testWidgets(
    'mode changes require a current revision, session scope and an explicit confirmation',
    (tester) async {
      const current = {
        'mode_id': 'plan',
        'revision': 'm1',
        'source': 'effective',
      };
      final h = Harness(
        tester,
        snapshot: session(
          patch: {'executionMode': current},
          operations: {
            'mode.list': {'enabled': true},
            'mode.select': {
              'enabled': true,
              'scopes': ['session'],
            },
          },
        ),
      );
      var changed = true;
      h.handler = (op, payload) async => payload['action'] == 'list'
          ? {
              'result': {
                'current': changed ? {...current, 'revision': 'm2'} : current,
                'items': [
                  {'id': 'plan', 'label': '规划', 'selectable': true},
                  {'id': 'work', 'label': '执行', 'selectable': true},
                ],
              },
            }
          : {
              ...accepted,
              'snapshot': session(
                patch: {
                  'pendingSettings': {'modeId': 'work'},
                },
              ),
            };
      final trigger = find.byTooltip('执行模式 · plan');
      await h.render();
      await h.tap(trigger);
      final modal = find.byKey(const ValueKey('composer-mode-dialog'));
      expect(tester.getCenter(modal), const Offset(600, 380));
      expect(tester.getSize(modal).width, 376);
      expect(find.text('执行'), findsNothing);
      expect(h.writes, isEmpty);
      await h.click('取消');
      changed = false;
      await h.tap(trigger);
      await h.click('执行');
      expect(h.writes, isEmpty);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(modal, findsNothing);
      expect(h.writes, isEmpty);
      await h.tap(trigger);
      await h.click('执行');
      await h.click('确认切换');
      expect(h.writes.single.op, 'modes');
      expect(h.writes.single.body, {
        'id': 'work',
        'scope': 'session',
        'action': 'select',
        'confirm': true,
      });
    },
  );

  testWidgets(
    'levels anchor beside the model on wide panes and replace it on phones',
    (tester) async {
      final h = Harness(tester);
      h.handler = (_, _) async => {
        'result': {
          'models': [atlas, other],
        },
      };
      await h.render();
      await h.tap(model);
      final original = tester.getCenter(find.text('Harbor'));
      await h.click('Harbor');
      expect(tester.getCenter(find.text('Harbor').first), original);
      expect(tester.getCenter(find.text('思考等级')).dx, lessThan(original.dx));
      h.size = const Size(1920, 1080);
      await h.render();
      expect(
        tester.getCenter(find.text('思考等级')).dx,
        greaterThan(tester.getCenter(find.text('Harbor').first).dx),
      );
      h.size = const Size(390, 844);
      await h.render();
      expect(find.text('Harbor'), findsOneWidget);
      expect(find.text('思考等级'), findsOneWidget);
      expect(find.text('Codex · 模型'), findsNothing);
      await h.click('Harbor');
      expect(find.text('Codex · 模型'), findsOneWidget);
      expect(h.calls.length, 1);
      expect(h.writes, isEmpty);
    },
  );

  testWidgets(
    'picker keyboard navigation and Escape leave the draft untouched',
    (tester) async {
      final h = Harness(tester);
      h.handler = (_, _) async => {
        'result': {
          'models': [atlas, other],
        },
      };
      await h.render();
      await h.type('草稿');
      await h.tap(model);
      await tester.sendKeyEvent(LogicalKeyboardKey.home);
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
      await tester.pumpAndSettle();
      expect(find.text('思考等级'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowLeft);
      await tester.pumpAndSettle();
      expect(find.text('Harbor'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.text('Harbor'), findsNothing);
      expect(h.controller.text, '草稿');
      expect(h.writes, isEmpty);
    },
  );

  testWidgets(
    'long and enlarged controls stay usable in a short window and after rotation',
    (tester) async {
      final h = Harness(tester)
        ..size = const Size(390, 350)
        ..scale = 1.5
        ..appearance = {'size': 20, 'preset': 'tide'};
      h.files.add(file);
      await h.render();
      await h.type('第一行\n第二行\n第三行\n第四行');
      expect(tester.takeException(), isNull);
      expect(tester.getRect(h.send).bottom, lessThanOrEqualTo(350));
      h
        ..size = const Size(810, 390)
        ..dark = true;
      await h.render();
      expect(tester.takeException(), isNull);
      expect(h.controller.text, endsWith('第四行'));
      expect(h.focus.hasFocus, isTrue);
      h
        ..size = const Size(320, 420)
        ..raw = session(pending: [approval, question]);
      h.focus.unfocus();
      await tester.pumpAndSettle();
      await h.render();
      expect(h.writes, isEmpty);
    },
  );
}
