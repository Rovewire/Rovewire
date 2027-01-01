import 'dart:async';

import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';

import 'fixtures.dart';
import 'harness.dart';

void main() {
  testWidgets(
    'a provisional tail is readable until the verified composer replaces it',
    (tester) async {
      final h = Harness(
        tester,
        snapshot: session(patch: {'historyPreview': 'checking'}),
      );
      await h.render();
      expect(find.text('已显示最近的消息，正在核对完整历史…'), findsOneWidget);
      expect(h.writes, isEmpty);
      h.raw = session(patch: {'historyPreview': 'failed'});
      await h.render();
      expect(find.text('历史核对失败，请重新打开对话。'), findsOneWidget);
      h.raw = session();
      await h.render();
      expect(find.text('已显示最近的消息，正在核对完整历史…'), findsNothing);
      await h.type('核对后继续');
      expect(h.controller.text, '核对后继续');
      expect(h.writes, isEmpty);
    },
  );

  testWidgets(
    'running messages use turn and queue guards, Ctrl Enter never silently falls back',
    (tester) async {
      final h = Harness(tester, snapshot: session(running: true));
      await h.render();
      await h.type('插话');
      await tester.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
      await tester.pumpAndSettle();
      expect(h.writes.single.body, {
        'mode': 'steer',
        'text': '插话',
        'files': [],
        'attemptId': 'attempt-1',
        'acknowledgedQueueRevision': 'q1',
      });
      await h.type('然后');
      await h.tap(find.byTooltip('发送方式'));
      await h.click('排到下一轮');
      expect(h.writes.last.body['mode'], 'queue');
      h.raw = session(running: true, controls: {'can_steer': false});
      await h.render();
      await h.type('先别排队');
      await tester.sendKeyDownEvent(LogicalKeyboardKey.metaLeft);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.sendKeyUpEvent(LogicalKeyboardKey.metaLeft);
      await tester.pumpAndSettle();
      expect(h.writes.length, 2);
      expect(h.controller.text, '先别排队');
    },
  );

  testWidgets(
    'queue confirmation is invalidated by edits, changed revisions and attachment identity',
    (tester) async {
      final h = Harness(
        tester,
        snapshot: session(
          patch: {
            'queue': [queued],
            'queueRevision': 'r1',
          },
        ),
      );
      await h.render();
      await h.type('继续检查');
      await h.tap(h.send);
      expect(h.writes, isEmpty);
      await h.click('取消');
      expect(find.text('保留并发送'), findsNothing);
      await h.tap(h.send);
      h.raw = session(
        patch: {
          'queue': [queued],
          'queueRevision': 'r2',
        },
      );
      await h.render();
      expect(find.text('保留并发送'), findsNothing);
      await h.tap(h.send);
      await h.type('换一个问题');
      expect(find.text('保留并发送'), findsNothing);
      await h.tap(h.send);
      h.files.add(file);
      await h.render();
      expect(find.text('保留并发送'), findsNothing);
      await h.tap(h.send);
      await h.click('保留并发送');
      expect(h.writes.single.body, {
        'mode': 'start',
        'text': '换一个问题',
        'files': ['upload-a'],
        'acknowledgedQueueRevision': 'r2',
      });
    },
  );

  testWidgets(
    'queue steer, remove and stop only act on the current revision and attempt',
    (tester) async {
      final h = Harness(
        tester,
        snapshot: session(
          running: true,
          patch: {
            'queue': [queued],
          },
        ),
      );
      await h.render();
      await h.click('引导');
      expect(h.writes.single.op, 'queue');
      expect(h.writes.single.body, {
        'action': 'steer',
        'itemId': 'item',
        'queueRevision': 'q1',
      });
      await h.click('移除');
      expect(h.writes.length, 1);
      h.raw = session(
        running: true,
        patch: {
          'queue': [queued],
          'queueRevision': 'q2',
        },
      );
      await h.render();
      await h.click('移除');
      expect(h.writes.last.body, {
        'action': 'remove',
        'itemId': 'item',
        'queueRevision': 'q2',
      });
      await h.tap(find.byTooltip('停止当前生成'));
      await h.tap(find.byTooltip('停止当前生成'));
      expect(h.writes.length, 3);
      expect(h.writes.last.op, 'cancel');
      expect(h.writes.last.body, {'attemptId': 'attempt-1'});
      h.raw = session(running: true, patch: {'queueRevision': 'q3'});
      await h.render();
      await h.tap(find.byTooltip('停止当前生成'));
      expect(h.writes.length, 3);
      h.raw = session(
        running: true,
        controls: {'active_attempt_id': 'attempt-2'},
      );
      await h.render();
      await h.tap(find.byTooltip('停止当前生成'));
      expect(h.writes.length, 4);
      expect(h.writes.last.body, {'attemptId': 'attempt-2'});
    },
  );

  testWidgets(
    'a pending read is always explicit, replies carry the exact revision, double click is inert',
    (tester) async {
      final h = Harness(
        tester,
        snapshot: session(
          operations: {
            'interaction.claim': {'enabled': true},
          },
          patch: {
            'summary': {'count': 1, 'claimable': true},
          },
        ),
      );
      await h.render();
      expect(h.calls, isEmpty);
      h.handler = (_, _) async => {
        'snapshot': session(pending: [approval]),
      };
      await h.click('接手作答');
      expect(h.calls.single.op, 'pending');
      h.raw = session(pending: [approval]);
      final ack = Completer<Json>();
      h.handler = (_, _) => ack.future;
      await h.render();
      expect(find.text('允许读取工作区中的 routes.json 吗？'), findsOneWidget);
      await tester.tap(find.text('允许一次'));
      await tester.tap(find.text('允许一次'));
      await tester.pump();
      expect(h.calls.length, 2);
      expect(h.calls.last.body, {
        'decision': 'allow_once',
        'interactionId': 'read-route',
        'revision': 'r1',
      });
      ack.complete(accepted);
      await tester.pumpAndSettle();
      await h.click('拒绝');
      expect(h.calls.length, 2);
      h.raw = session(
        pending: [
          {...approval, 'revision': 'r2'},
        ],
      );
      await h.render();
      await h.click('拒绝');
      expect(h.calls.last.body, {
        'decision': 'decline',
        'interactionId': 'read-route',
        'revision': 'r2',
      });
      h.raw = session(
        pending: [approval],
        patch: {
          'summary': {'count': 0},
        },
      );
      await h.render();
      expect(find.text('允许一次'), findsNothing);
    },
  );

  testWidgets(
    'an old approval gesture and duplicate interaction IDs cannot grant access',
    (tester) async {
      final h = Harness(tester, snapshot: session(pending: [approval]));
      await h.render();
      final old = tester
          .widget<RwAction>(
            find.ancestor(
              of: find.text('允许一次'),
              matching: find.byType(RwAction),
            ),
          )
          .onPressed!;
      h.raw = session(
        pending: [
          {...approval, 'revision': 'r2'},
        ],
      );
      await h.render();
      old();
      await tester.pumpAndSettle();
      expect(h.writes, isEmpty);
      h.raw = session(
        pending: [
          approval,
          {...approval, 'revision': 'r2'},
        ],
      );
      await h.render();
      expect(find.text('允许一次'), findsNothing);
      expect(find.text('请在原应用中处理此请求。'), findsOneWidget);
      expect(h.writes, isEmpty);
    },
  );

  testWidgets(
    'answer composition and a changed form discard any stale interim answer',
    (tester) async {
      final h = Harness(tester, snapshot: session(pending: [question]));
      await h.render();
      await h.click('代码');
      await tester.showKeyboard(h.input);
      tester.testTextInput.updateEditingValue(
        const TextEditingValue(
          text: 'zhong',
          selection: TextSelection.collapsed(offset: 5),
          composing: TextRange(start: 0, end: 5),
        ),
      );
      await tester.pumpAndSettle();
      await h.click('下一题');
      expect(find.text('代码'), findsOneWidget);
      expect(h.writes, isEmpty);
      await h.type('中文');
      await h.click('下一题');
      await h.type('注释');
      h.raw = session(
        pending: [
          {...question, 'revision': 'v3'},
        ],
      );
      await h.render();
      expect(find.text('注释'), findsNothing);
      expect(find.text('中文'), findsNothing);
      expect(find.text('代码'), findsOneWidget);
      await h.click('下一题');
      expect(find.text('提交回答'), findsNothing);
      expect(h.writes, isEmpty);
    },
  );

  testWidgets(
    'a new interaction leaves the editor, undo history and selection intact',
    (tester) async {
      final h = Harness(tester);
      await h.render();
      await h.type('草稿');
      final field = tester.state<EditableTextState>(find.byType(EditableText));
      h.raw = session(pending: [approval]);
      await h.render();
      expect(
        tester.state<EditableTextState>(find.byType(EditableText)),
        same(field),
      );
      expect(h.focus.hasFocus, isTrue);
      expect(find.text('允许一次'), findsNothing);
      await h.tap(find.textContaining('请求确认 ·'));
      expect(find.text('允许一次'), findsOneWidget);
      await h.click('继续草稿');
      expect(h.controller.text, '草稿');
      expect(h.focus.hasFocus, isTrue);
      expect(h.calls, isEmpty);
    },
  );

  testWidgets(
    'question pages retain answers across a sibling and serialize selected IDs in display order',
    (tester) async {
      final h = Harness(
        tester,
        snapshot: session(pending: [question, approval]),
      );
      await h.render();
      await h.click('说明');
      await h.click('代码');
      await h.type('补充说明一');
      await h.tap(find.byTooltip('下一项请求'));
      expect(find.text('允许一次'), findsOneWidget);
      h.raw = session(pending: [approval, question]);
      await h.render();
      expect(find.text('允许一次'), findsOneWidget);
      await h.tap(find.byTooltip('下一项请求'));
      expect(find.text('补充说明一'), findsOneWidget);
      await h.click('下一题');
      await h.type('保留原文');
      await h.click('上一题');
      await h.click('下一题');
      await h.click('提交回答');
      expect(h.writes.single.body, {
        'interactionId': 'ask',
        'revision': 'v2',
        'answers': [
          {
            'id': 'parts',
            'selected_ids': ['a', 'b'],
            'custom': '补充说明一',
          },
          {'id': 'note', 'selected_ids': [], 'custom': '保留原文'},
        ],
      });
    },
  );

  testWidgets(
    'unsupported grants are handed off, offline and revoked choices cannot be approved',
    (tester) async {
      final h = Harness(
        tester,
        snapshot: session(
          pending: [
            {...approval, 'is_secret': true},
          ],
        ),
      );
      await h.render();
      expect(find.text('请在原应用中处理此请求。'), findsOneWidget);
      expect(find.text('允许一次'), findsNothing);
      h
        ..raw = session(pending: [approval])
        ..connected = false;
      await h.render();
      await h.click('允许一次');
      h
        ..connected = true
        ..raw = session(pending: [approval], controls: {'can_respond': false});
      await h.render();
      expect(find.text('允许一次'), findsNothing);
      expect(h.writes, isEmpty);
    },
  );
}
