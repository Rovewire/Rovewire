import 'dart:async';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/workspace/workspace.dart';
import 'fixture.dart';
import 'harness.dart';

void main() {
  testWidgets(
    'a narrow summary preserves Chinese references and gives labels the remaining width',
    (t) async {
      final data = projection(
        extra: {
          'plan': {
            'items': [
              {'text': '校验东岬的两个分区', 'state': 'in_progress'},
            ],
          },
        },
        rows: [
          {
            'kind': 'assistant',
            'cursor': '14',
            'text': '[rovewire-ref:charts/东岬.md#L14]',
          },
        ],
      );
      WorkspaceLocation? target;
      final slots = workspaceDrawerContexts(
        data: data,
        onAction: respond,
        onLocate: (location) => target = location,
      );
      await mountPanel(
        t,
        host(RwScrollView(child: slots.activity), width: 236),
      );
      expect(find.text('来源'), findsOneWidget);
      expect(t.getSize(find.text('校验东岬的两个分区')).width, greaterThan(110));
      await tap(t, find.text('东岬.md'));
      expect(target?.cursor, '14');
      expect(t.takeException(), isNull);
    },
  );

  testWidgets(
    'menu adds context and changes, closing returns to previous tab and files remain addressable',
    (tester) async {
      await mountPanel(
        tester,
        panel(data: projection(rows: [event('5')]), width: 460),
      );
      await tap(tester, find.byTooltip('新建标签页'));
      await tap(tester, find.text('上下文'));
      expect(find.text('当前会话'), findsOneWidget);
      expect(find.text('最近文件变更'), findsOneWidget);
      expect(find.byType(AgentBadge), findsOneWidget);
      await tap(tester, find.byTooltip('新建标签页'));
      await tap(tester, find.text('文件变更'));
      expect(find.text('已修改 2 个文件'), findsOneWidget);
      await tap(tester, find.byTooltip('关闭 文件变更'));
      expect(find.text('当前会话'), findsOneWidget);
      await tap(tester, find.byTooltip('打开文件'));
      expect(find.text('README.md'), findsOneWidget);
    },
  );

  testWidgets(
    'context keeps current plan visible, exposes only granted tasks and locates original message',
    (tester) async {
      WorkspaceLocation? target;
      Json? media;
      final data = projection(
        extra: {
          'plan': {
            'items': [
              for (var i = 0; i < 7; i++)
                {'text': 'step $i', 'state': i < 5 ? 'completed' : 'pending'},
            ],
          },
        },
        operations: {
          'resource.read': {'enabled': true},
          'job.list': {'enabled': true},
        },
        tasks: {
          'key': 'binding-a',
          'agents': [
            {'label': 'unauthorized', 'state': 'resident'},
          ],
          'jobs': [
            {'kind': 'lint', 'state': 'running', 'progress': '3 / 8'},
            {'kind': 'build', 'state': 'completed'},
          ],
        },
        rows: [
          {
            'kind': 'user',
            'cursor': '9',
            'text': '[rovewire-ref:src/main.dart:18]',
          },
          {
            'kind': 'assistant',
            'cursor': '10',
            'media': [
              {
                'type': 'image',
                'resourceId': 'id',
                'name': 'plot.png',
                'availability': 'available',
              },
              {
                'type': 'file',
                'resourceId': 'blocked',
                'name': 'never.txt',
                'availability': 'restricted',
              },
            ],
          },
        ],
      );
      await mountPanel(
        tester,
        host(
          WorkspaceContext(
            data: data,
            onAction: respond,
            onMedia: (m) => media = m,
            onLocate: (location) => target = location,
          ),
        ),
      );
      expect(find.text('step 5'), findsOneWidget);
      expect(find.text('step 0'), findsNothing);
      expect(find.text('3 / 8'), findsOneWidget);
      expect(find.text('unauthorized'), findsNothing);
      expect(find.text('never.txt'), findsNothing);
      await tap(tester, find.text('查看其余 1 项'));
      expect(find.text('build'), findsOneWidget);
      await tap(tester, find.text('plot.png'));
      expect(media?['resourceId'], 'id');
      await tap(tester, find.text('main.dart'));
      expect(target?.cursor, '9');
      await tap(tester, find.text('展开前 5 个已完成步骤'));
      expect(find.text('step 0'), findsOneWidget);
      await tap(tester, find.text('任务计划'));
      expect(find.text('step 5'), findsNothing);
    },
  );

  testWidgets(
    'context references original file index and never sums changes from earlier turns',
    (tester) async {
      final calls = <Json>[];
      WorkspaceLocation? location;
      final data = projection(rows: [event('3'), event('5')]);
      await mountPanel(
        tester,
        host(
          WorkspaceContext(
            data: data,
            filesOnly: true,
            shrinkWrap: true,
            onAction: (op, body) async {
              expect(op, 'changes');
              calls.add(body);
              return summary();
            },
            onLocate: (l) => location = l,
          ),
        ),
      );
      expect(calls.single, {'action': 'summary', 'seq': '5'});
      expect(find.text('+27'), findsOneWidget);
      expect(find.text('−8'), findsOneWidget);
      await tap(tester, find.text('position.test.ts'));
      expect(location?.seq, '5');
      expect(location?.cursor, 'c-5');
      expect(location?.fileIndex, 1);
      expect(calls.length, 1);
    },
  );

  testWidgets(
    'change summary requests the actual service index, supports hunks and switches turns',
    (tester) async {
      final calls = <Json>[];
      await mountPanel(
        tester,
        panel(
          tab: WorkspaceTab.changes,
          data: projection(rows: [event('1'), event('2')]),
          action: (op, body) async {
            expect(op, 'changes');
            calls.add(body);
            if (body['action'] == 'summary') return summary();
            return result({
              'change_id': 'edit-1',
              'file_id': 'file-b',
              'revision': 'v1',
              'truncated': true,
              'hunks': [
                {
                  'oldStart': 7,
                  'newStart': 8,
                  'lines': [
                    '-before',
                    {'text': '+after'},
                  ],
                },
              ],
            });
          },
        ),
      );
      await tap(tester, find.text('position.test.ts'));
      expect(calls.last, {'action': 'diff', 'seq': '2', 'index': 1});
      expect(find.text('@@ -7,0 +8,0 @@'), findsOneWidget);
      expect(find.text('+after'), findsOneWidget);
      expect(find.text('仅显示部分差异。'), findsOneWidget);
      await tap(tester, find.byTooltip('更早的变更'));
      expect(calls.last, {'action': 'summary', 'seq': '1'});
      expect(find.text('+after'), findsNothing);
      await tap(tester, find.byTooltip('更新的变更'));
      expect(calls.last, {'action': 'summary', 'seq': '2'});
    },
  );

  testWidgets('no diff requests for binary, oversized or summary-only files', (
    tester,
  ) async {
    final calls = <Json>[];
    await mountPanel(
      tester,
      panel(
        tab: WorkspaceTab.changes,
        data: projection(
          rows: [event('all')],
          operations: {
            'changes.diff': {'enabled': false},
          },
        ),
        action: (op, body) async {
          calls.add(body);
          return summary(
            files: [
              {'file_id': 'x', 'path': 'data', 'binary': true},
              {'file_id': 'y', 'path': 'huge', 'oversized': true},
              {'file_id': 'z', 'path': 'tiny'},
            ],
          );
        },
      ),
    );
    for (final text in ['二进制文件', '文件过大', '仅提供摘要']) {
      expect(find.text(text), findsOneWidget);
    }
    for (final label in ['data', 'huge', 'tiny']) {
      await tap(tester, find.text(label));
    }
    expect(calls.length, 1);
  });

  testWidgets(
    'revision changes and reused file positions retire the old diff, even on eviction',
    (tester) async {
      final calls = <Json>[];
      var count = 0;
      await mountPanel(
        tester,
        panel(
          tab: WorkspaceTab.changes,
          data: projection(rows: [event('turn')]),
          action: (op, body) async {
            calls.add(body);
            if (body['action'] == 'summary') {
              count++;
              return count == 1
                  ? summary()
                  : summary(
                      rev: 'v2',
                      files: [
                        {'file_id': 'replaced', 'path': 'new.ts'},
                      ],
                    );
            }
            if (count == 1) throw const ClientFailure('invalid_request');
            return diff(rev: 'v1');
          },
        ),
      );
      await tap(tester, find.text('position.ts'));
      expect(find.text('文件列表已变化，已收起原来的差异。'), findsOneWidget);
      expect(find.text('new.ts'), findsOneWidget);
      expect(calls.length, 3);
      await tap(tester, find.text('new.ts'));
      expect(calls.length, 5);
      expect(find.textContaining('anchor ??'), findsNothing);
    },
  );

  testWidgets(
    'closing a pending diff or redacting a revision retires its late response',
    (tester) async {
      var pending = Completer<Json>();
      final data = projection(rows: [event('5')]);
      Future<Json> read(String op, Json body) async =>
          body['action'] == 'summary' ? summary() : pending.future;
      await mountPanel(
        tester,
        host(WorkspaceChanges(data: data, onAction: read)),
      );
      await tap(tester, find.text('position.ts'));
      expect(find.text('正在加载文件差异…'), findsOneWidget);
      await tap(tester, find.text('position.ts'));
      pending.complete(diff());
      await tester.pumpAndSettle();
      expect(find.textContaining('anchor ??'), findsNothing);
      pending = Completer<Json>();
      await tap(tester, find.text('position.ts'));
      await mountPanel(
        tester,
        host(
          WorkspaceChanges(
            data: projection(
              rows: [
                {...event('5'), 'restricted': true},
              ],
            ),
            onAction: read,
          ),
        ),
      );
      pending.complete(diff());
      await tester.pumpAndSettle();
      expect(find.text('暂无文件变更'), findsOneWidget);
      expect(find.textContaining('anchor ??'), findsNothing);
      expect(find.text('position.ts'), findsNothing);
    },
  );

  testWidgets(
    'revoking a diff clears all visible names and no transport message escapes',
    (tester) async {
      await mountPanel(
        tester,
        panel(
          tab: WorkspaceTab.changes,
          data: projection(rows: [event('5')]),
          action: (op, body) async {
            if (body['action'] == 'summary') return summary();
            throw const ClientFailure(
              'permission_denied',
              details: {'message': 'forbidden path'},
            );
          },
        ),
      );
      await tap(tester, find.text('position.ts'));
      expect(find.text('工作区暂不可用，请检查目录或访问权限'), findsOneWidget);
      expect(find.text('position.test.ts'), findsNothing);
      expect(find.textContaining('forbidden'), findsNothing);
      expect(find.byTooltip('新建标签页'), findsNothing);
    },
  );
}
