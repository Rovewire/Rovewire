import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/components.dart'
    show EditableText, TextField;
import 'package:rovewire_ui/src/core/channel.dart' show ClientFailure;
import 'package:rovewire_ui/src/core/json.dart';

import 'fixtures.dart';
import 'harness.dart';

void main() {
  testWidgets(
    'autofill is disabled for drafts, command arguments, and interaction answers',
    (tester) async {
      final h = Harness(tester);
      void checkFields() {
        final fields = tester.widgetList<TextField>(
          find.byType(TextField, skipOffstage: false),
        );
        final editors = tester.widgetList<EditableText>(
          find.byType(EditableText, skipOffstage: false),
        );
        expect(fields, isNotEmpty);
        expect(editors, isNotEmpty);
        for (final field in fields) {
          expect(field.autofillHints, isNull);
        }
        for (final editor in editors) {
          expect(editor.autofillHints, isNull);
        }
      }

      await h.render();
      await h.type('会话草稿');
      checkFields();
      h.handler = (_, _) async => {
        'supported': true,
        'candidates': [
          {'id': 'review'},
        ],
      };
      await h.type('/r');
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pumpAndSettle();
      expect(find.byTooltip('取消命令'), findsOneWidget);
      await h.type('命令参数');
      checkFields();
      h.focus.unfocus();
      await tester.pumpAndSettle();
      h.raw = session(key: 'other', pending: [question]);
      await h.render();
      expect(find.text('代码'), findsOneWidget);
      await h.type('表单回答');
      checkFields();
      expect(h.writes, isEmpty);
    },
  );

  testWidgets(
    'reading column, shell, tools and gutters match desktop and phone dimensions',
    (tester) async {
      final h = Harness(tester);
      await h.render();
      expect(tester.getRect(h.box), const Rect.fromLTWH(350, 644, 768, 98));
      expect(tester.getRect(h.send), const Rect.fromLTWH(1073, 697, 36, 36));
      expect(
        tester.getRect(find.byTooltip('添加附件')),
        const Rect.fromLTWH(359, 697, 36, 36),
      );
      expect(find.text('输入消息，@ 引用文件，/ 查看命令'), findsOneWidget);
      expect(find.text('允许编辑工作区'), findsOneWidget);
      await h.type('继续核对第二段航线，保留上次的阅读位置。');
      h.controller.selection = const TextSelection(
        baseOffset: 3,
        extentOffset: 9,
      );
      h
        ..size = const Size(390, 844)
        ..dark = true;
      await h.render();
      expect(tester.getRect(h.box), const Rect.fromLTWH(16, 730, 358, 102));
      expect(tester.getRect(h.send), const Rect.fromLTWH(325, 783, 40, 40));
      expect(
        tester.getRect(find.byTooltip('添加附件')),
        const Rect.fromLTWH(25, 783, 40, 40),
      );
      expect(find.text('允许编辑工作区'), findsNothing);
      expect(
        h.controller.selection,
        const TextSelection(baseOffset: 3, extentOffset: 9),
      );
      expect(h.focus.hasFocus, isTrue);
      expect(h.calls, isEmpty);
    },
  );

  testWidgets(
    'composition blocks candidate queries, activation and repeated Enter',
    (tester) async {
      final h = Harness(tester);
      await h.render();
      await tester.showKeyboard(h.input);
      tester.testTextInput.updateEditingValue(
        const TextEditingValue(
          text: '@zhong',
          composing: TextRange(start: 1, end: 6),
          selection: TextSelection.collapsed(offset: 6),
        ),
      );
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await h.tap(h.send);
      expect(h.calls, isEmpty);
      expect(h.controller.text, '@zhong');
      await h.type('第一行');
      await tester.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      expect(h.controller.text, '第一行\n');
      expect(h.calls, isEmpty);
      final ack = Completer<Json>();
      h.handler = (_, _) => ack.future;
      await tester.sendKeyDownEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyRepeatEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      expect(h.writes.single.body, {
        'text': '第一行\n',
        'mode': 'start',
        'files': [],
      });
      await h.type('第二个草稿');
      ack.complete(accepted);
      await tester.pumpAndSettle();
      expect(h.controller.text, '第二个草稿');
    },
  );

  testWidgets(
    'a stream of snapshot updates retains focus, selection and the unsent draft',
    (tester) async {
      final h = Harness(tester, snapshot: session(running: true));
      await h.render();
      await tester.showKeyboard(h.input);
      var draft = '';
      for (var i = 1; i <= 48; i++) {
        draft += '文';
        final value = TextEditingValue(
          text: draft,
          selection: TextSelection.collapsed(offset: draft.length),
        );
        tester.testTextInput.updateEditingValue(value);
        h.raw = session(
          running: true,
          patch: {
            'generation': i,
            'drafts': [
              {'text': '$i'},
            ],
          },
        );
        if (i % 6 == 0)
          h.size = h.size.width > 780
              ? const Size(390, 844)
              : const Size(1200, 760);
        await h.render(settle: false);
        expect(h.focus.hasFocus, isTrue);
        expect(h.controller.value, value);
      }
      expect(h.writes, isEmpty);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(h.writes.single.body['text'], draft);
      expect(h.writes.single.body['mode'], 'queue');
    },
  );

  testWidgets(
    'rejection retains the draft, an unknown outcome requires reconciliation',
    (tester) async {
      final h = Harness(tester);
      await h.render();
      h.handler = (_, _) async => throw const ClientFailure('session_busy');
      await h.type(' 工作内容  ');
      await h.tap(h.send);
      expect(h.controller.text, ' 工作内容  ');
      h.handler = (_, _) async => {'status': 'ok'};
      await h.tap(h.send);
      await h.tap(h.send);
      expect(h.writes.length, 2);
      expect(find.textContaining('请勿重复提交'), findsOneWidget);
      h
        ..connected = false
        ..handler = null;
      await h.render();
      await h.tap(h.send);
      h.connected = true;
      await h.render();
      await h.tap(h.send);
      expect(h.writes.length, 2);
      h.recovery++;
      await h.render();
      await h.tap(h.send);
      expect(h.controller.text, isEmpty);
      expect(h.writes.length, 3);
    },
  );

  testWidgets(
    'removing attachment and selecting a file only send resource IDs',
    (tester) async {
      final h = Harness(tester);
      await h.render();
      h.attachment = () async {
        h.files.add(file);
        return [file];
      };
      await h.tap(find.byTooltip('添加附件'));
      await h.render();
      await h.tap(find.text('routes.json'));
      expect(h.opened, [0]);
      await h.tap(h.send);
      expect(h.calls, isEmpty);
      expect(find.textContaining('文字说明'), findsOneWidget);
      await h.type('/test abc');
      await h.tap(h.send);
      expect(h.calls, isEmpty);
      await h.tap(find.byTooltip('移除 routes.json'));
      await h.render();
      expect(h.files, isEmpty);
      h.files.add(file);
      await h.render();
      await h.type('检查文件');
      await h.tap(h.send);
      expect(h.writes.single.body, {
        'mode': 'start',
        'text': '检查文件',
        'files': ['upload-a'],
      });
    },
  );

  testWidgets(
    'file picker reconnects editing after rebuilding chips and respects revocation',
    (tester) async {
      final h = Harness(tester);
      await h.render();
      await h.type('检查附件');
      final chosen = Completer<List<Json>>();
      h.attachment = () => chosen.future;
      await h.tap(find.byTooltip('添加附件'));
      expect(h.focus.hasFocus, isFalse);
      h.files.add(file);
      chosen.complete([file]);
      await h.render();
      expect(h.focus.hasPrimaryFocus, isTrue);
      expect(tester.testTextInput.isVisible, isTrue);
      expect(h.controller.text, '检查附件');
      expect(h.writes, isEmpty);
      final stale = Completer<List<Json>>();
      h.attachment = () => stale.future;
      await h.tap(find.byTooltip('添加附件'));
      h.connected = false;
      await h.render();
      stale.complete([file]);
      await tester.pumpAndSettle();
      expect(h.focus.hasFocus, isFalse);
      expect(h.writes, isEmpty);
    },
  );

  testWidgets(
    'a cancelled picker does not send, and submit revocation hides its action',
    (tester) async {
      final h = Harness(tester);
      final chooser = Completer<List<Json>>();
      int picks = 0;
      h.attachment = () {
        picks++;
        return chooser.future;
      };
      await h.render();
      await h.type('保留草稿');
      await h.tap(find.byTooltip('添加附件'));
      await h.tap(h.send);
      expect(picks, 1);
      expect(h.calls, isEmpty);
      chooser.complete([]);
      await tester.pumpAndSettle();
      expect(h.controller.text, '保留草稿');
      h.raw = session(
        operations: {
          'message.submit': {'enabled': false},
        },
      );
      await h.render();
      expect(find.byTooltip('添加附件'), findsNothing);
      await h.tap(h.send);
      expect(h.calls, isEmpty);
    },
  );

  testWidgets(
    'command validation cannot dispatch after editing or switching sessions',
    (tester) async {
      final h = Harness(tester);
      await h.render();
      for (final switchSession in [false, true]) {
        final listing = Completer<Json>();
        h.handler = (_, _) => listing.future;
        await h.type('/review last');
        await h.tap(h.send);
        expect(h.calls.last.body, {'kind': 'command', 'query': ''});
        if (switchSession) {
          h.raw = session(key: 'different');
          await h.render();
        } else {
          await h.type('改成普通消息');
        }
        listing.complete({
          'supported': true,
          'candidates': [
            {'id': 'review'},
          ],
        });
        await tester.pumpAndSettle();
        expect(h.writes, isEmpty);
        expect(h.controller.text, switchSession ? '/review last' : '改成普通消息');
      }
    },
  );

  testWidgets(
    'an old candidate never replaces a newer cursor range or another binding',
    (tester) async {
      final h = Harness(tester);
      final old = Completer<Json>();
      h.handler = (op, body) async => body['query'] == 'a'
          ? old.future
          : {
              'supported': true,
              'candidates': [
                {'id': 'routes.json'},
                {'id': 'README.md'},
              ],
            };
      await h.render();
      await h.type('甲 @a');
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      expect(h.writes, isEmpty);
      await h.type('甲 @r');
      old.complete({
        'supported': true,
        'candidates': [
          {'id': 'a.dart'},
        ],
      });
      await tester.pumpAndSettle();
      expect(find.text('@a.dart'), findsNothing);
      expect(find.text('@routes.json'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowUp);
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.tab);
      await tester.pumpAndSettle();
      expect(h.controller.text, '甲 @README.md ');
      expect(h.writes, isEmpty);
      await h.type('@');
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.text('@routes.json'), findsNothing);
      await h.type('@r');
      h.raw = session(key: 'b');
      await h.render();
      expect(find.text('@routes.json'), findsNothing);
    },
  );

  for (final source in ['native', 'capability', 'both', 'neither']) {
    testWidgets(
      '/compact has one route and never becomes a chat message ($source)',
      (tester) async {
        final native = source == 'native' || source == 'both';
        final capability = source == 'capability' || source == 'both';
        final h = Harness(
          tester,
          snapshot: session(
            operations: {
              'context.compact': {'enabled': capability},
              if (source == 'capability') 'command.invoke': {'enabled': false},
            },
          ),
        );
        h.handler = (op, body) async => op == 'candidates'
            ? {
                'supported': true,
                'candidates': [
                  if (native) {'id': 'compact', 'description': 'Agent 压缩'},
                ],
              }
            : accepted;
        await h.render();
        await h.type('/comp');
        expect(
          find.text('/compact'),
          native || capability ? findsOneWidget : findsNothing,
        );
        if (native || capability) {
          await tester.sendKeyEvent(LogicalKeyboardKey.enter);
          await tester.pumpAndSettle();
          expect(h.writes, isEmpty);
          expect(h.controller.text, '/compact ');
          await h.type('保留任务计划');
          await tester.sendKeyEvent(LogicalKeyboardKey.enter);
          await tester.pumpAndSettle();
          expect(h.writes.single.op, native ? 'command' : 'compact');
          expect(
            h.writes.single.body,
            native
                ? {'commandId': 'compact', 'arguments': '保留任务计划'}
                : {'confirm': true, 'instructions': '保留任务计划'},
          );
          expect(h.controller.text, isEmpty);
        }
        await h.type('/compact 保留变更');
        await h.tap(h.send);
        if (native || capability) {
          expect(h.writes.length, 2);
          expect(h.writes.last.op, native ? 'command' : 'compact');
        } else {
          expect(h.writes, isEmpty);
          expect(h.controller.text, '/compact 保留变更');
        }
      },
    );
  }

  testWidgets(
    'a claimed command keeps its prefix, typed commands cannot fall back to chat',
    (tester) async {
      final h = Harness(tester);
      h.handler = (op, body) async => op == 'candidates'
          ? {
              'supported': true,
              'candidates': [
                {'id': 'review', 'description': '审查更改'},
              ],
            }
          : accepted;
      await h.render();
      await h.type('/r');
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(h.controller.text, '/review ');
      expect(find.byTooltip('取消命令'), findsOneWidget);
      await h.type('  入口  ');
      expect(h.controller.text, '/review   入口  ');
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(h.writes.single.op, 'command');
      expect(h.writes.single.body, {'commandId': 'review', 'arguments': '入口'});
      expect(h.controller.text, isEmpty);
      await h.type('/unsupported extra');
      await h.tap(h.send);
      expect(h.writes.length, 1);
      expect(h.controller.text, '/unsupported extra');
      await h.type('/diag');
      await h.click('打开或关闭连接与诊断');
      expect(h.locals, ['diag']);
      expect(h.controller.text, isEmpty);
    },
  );

  testWidgets(
    'read-only and external ownership never submit or reveal a read-only draft',
    (tester) async {
      final h = Harness(
        tester,
        snapshot: session(
          mode: 'read',
          patch: {'occupancy': 'external_locked'},
        ),
      );
      h.controller.text = '私有草稿';
      await h.render();
      expect(h.input, findsNothing);
      expect(find.textContaining('私有草稿'), findsNothing);
      expect(find.text('外部占用 · 只读'), findsOneWidget);
      expect(find.text('允许编辑工作区'), findsNothing);
      h.raw = session(patch: {'occupancy': 'external_locked'});
      await h.render();
      await h.type('可以先写草稿');
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      expect(h.writes, isEmpty);
      expect(h.controller.text, '可以先写草稿');
    },
  );
}
