import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/app/session_pane.dart' show SessionSummary;
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/settings/diagnostics.dart';
import 'package:rovewire_ui/src/settings/settings_data.dart';
import 'package:rovewire_ui/src/workspace/workspace.dart';
import 'fixture.dart';
import 'harness.dart';

Widget drawer({
  required String? owner,
  String tab = 'activity',
  bool granted = true,
  bool diffEnabled = true,
  bool online = true,
  String? taskOwner,
  WorkspaceAction action = respond,
  ValueChanged<WorkspaceLocation>? locate,
  ValueChanged<Json>? media,
  VoidCallback? denied,
}) {
  final key = 'binding-$owner';
  final session = owner == null
      ? null
      : <String, dynamic>{
          ...hub.snapshots[key]!,
          'plan': {
            'items': [
              {'state': 'in_progress', 'text': 'plan-$owner'},
            ],
          },
          'features': [
            'agent.list',
            'job.list',
            'changes.summary',
            'changes.diff',
            'resource.read',
          ],
          'capabilities': {
            'operations': {
              'changes.diff': {'enabled': diffEnabled},
            },
          },
          'rows': [
            {
              'kind': 'user',
              'cursor': 'input-$owner',
              'text': '[rovewire-ref:lib/ref-$owner.dart#L14]',
            },
            {
              'kind': 'assistant',
              'cursor': 'output-$owner',
              'media': [
                {
                  'resourceId': 'plot-$owner',
                  'type': 'image',
                  'name': '$owner.png',
                  'availability': 'available',
                },
                {
                  'resourceId': 'hidden',
                  'type': 'file',
                  'name': 'hidden.log',
                  'availability': 'restricted',
                },
              ],
            },
            // Same event index must not reuse a summary across bindings.
            event('turn'),
          ],
        };
  final data = session == null
      ? null
      : WorkspaceData.fromSnapshot(
          session,
          mount(extra: {'canRead': granted, 'canBrowseFiles': false}),
          status: hub.status,
          online: online,
          backgroundTasks: {
            'key': 'binding-${taskOwner ?? owner}',
            'agents': [
              {'state': 'resident', 'label': 'agent-${taskOwner ?? owner}'},
            ],
            'jobs': [
              {'state': 'running', 'kind': 'job-${taskOwner ?? owner}'},
            ],
          },
        );
  final slots = workspaceDrawerContexts(
    data: data,
    onAction: action,
    onLocate: locate,
    onMedia: media,
    onDenied: denied,
  );
  if (tab == 'activity') {
    final focus = FocusNode();
    addTearDown(focus.dispose);
    return host(
      SessionSummary(
        docked: false,
        group: focus,
        focus: focus,
        onClose: () {},
        onOpenPanel: () {},
        onDismiss: () {},
        child: slots.activity,
      ),
    );
  }
  return host(
    DiagnosticsDrawer(
      data: SettingsData.fromJson(
        hub.status,
        hub.catalog,
        {},
        session: session,
        connected: online,
      ),
      onClose: () {},
      initialTab: tab,
      fileContext: slots.fileContext,
    ),
  );
}

Json changesFor(String owner) => summary(
  files: [
    {
      'file_id': 'file-a',
      'path': 'src/change-$owner.ts',
      'added': 27,
      'deleted': 8,
    },
  ],
);

void main() {
  testWidgets(
    'the floating summary scrolls sources, outputs, locations and inline diffs',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(390, 844);
      addTearDown(tester.view.reset);
      final calls = <Json>[];
      WorkspaceLocation? last;
      Json? opened;
      await mountPanel(
        tester,
        drawer(
          owner: 'a',
          locate: (v) => last = v,
          media: (v) => opened = v,
          action: (op, body) async {
            expect(op, 'changes');
            calls.add(body);
            return body['action'] == 'summary' ? changesFor('a') : diff();
          },
        ),
      );
      expect(calls.single, {'action': 'summary', 'seq': 'turn'});
      for (final label in [
        '子代理',
        '后台任务',
        '任务计划',
        '来源',
        '输出内容',
        '最近文件变更',
        'agent-a',
        'job-a',
        'plan-a',
        'a.png',
        'ref-a.dart',
        'change-a.ts',
      ]) {
        expect(find.text(label), findsOneWidget, reason: label);
      }
      expect(find.text('hidden.log'), findsNothing);
      await tap(tester, find.text('a.png'));
      expect(opened?['resourceId'], 'plot-a');
      await tap(tester, find.byTooltip('在对话中定位 a.png'));
      expect(last?.cursor, 'output-a');
      await tap(tester, find.text('ref-a.dart'));
      expect(last?.cursor, 'input-a');
      await tap(tester, find.text('change-a.ts'));
      expect(last?.seq, 'turn');
      expect(last?.fileIndex, 0);
      expect(last?.cursor, 'c-turn');
      expect(calls.length, 1);
      await tap(tester, find.byTooltip('查看差异 change-a.ts'));
      expect(calls.last, {'action': 'diff', 'seq': 'turn', 'index': 0});
      expect(find.textContaining('anchor ??'), findsOneWidget);
      await tap(tester, find.byTooltip('收起差异 change-a.ts'));
      expect(find.textContaining('anchor ??'), findsNothing);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'fileContext excludes plan and workers, allows navigation but no disabled diff or directory reads',
    (tester) async {
      final calls = <Json>[];
      WorkspaceLocation? last;
      await mountPanel(
        tester,
        drawer(
          owner: 'b',
          tab: 'files',
          diffEnabled: false,
          locate: (v) => last = v,
          action: (op, body) async {
            expect(op, 'changes');
            calls.add(body);
            return changesFor('b');
          },
        ),
      );
      expect(calls.single, {'action': 'summary', 'seq': 'turn'});
      for (final label in [
        '最近文件变更',
        '附件与引用',
        '输出内容',
        'b.png',
        'ref-b.dart',
        'change-b.ts',
        '收发箱',
      ]) {
        expect(find.text(label), findsOneWidget, reason: label);
      }
      for (final label in [
        '子代理',
        '后台任务',
        '任务计划',
        '当前会话',
        'agent-b',
        'job-b',
        'plan-b',
        'hidden.log',
      ]) {
        expect(find.text(label), findsNothing, reason: label);
      }
      expect(find.byTooltip('查看差异 change-b.ts'), findsNothing);
      await tap(tester, find.text('change-b.ts'));
      expect(last?.fileIndex, 0);
      expect(calls.length, 1);
    },
  );

  testWidgets(
    'switching A to B ignores stale tasks and same-seq summary, revocation and empty sessions purge both slots',
    (tester) async {
      final first = Completer<Json>();
      await mountPanel(
        tester,
        drawer(owner: 'a', action: (_, _) => first.future),
      );
      expect(find.text('agent-a'), findsOneWidget);
      await mountPanel(
        tester,
        drawer(
          owner: 'b',
          taskOwner: 'a',
          action: (_, _) async => changesFor('b'),
        ),
      );
      first.complete(changesFor('a'));
      await tester.pumpAndSettle();
      expect(find.text('change-b.ts'), findsOneWidget);
      expect(find.text('agent-a'), findsNothing);
      expect(find.text('plan-a'), findsNothing);
      expect(find.text('change-a.ts'), findsNothing);
      await mountPanel(
        tester,
        drawer(owner: 'b', action: (_, _) async => changesFor('b')),
      );
      for (final label in ['plan-b', 'agent-b', 'job-b', 'change-b.ts']) {
        expect(find.text(label), findsOneWidget);
      }
      int calls = 0;
      Future<Json> denied(String op, Json payload) async {
        calls++;
        return changesFor('a');
      }

      for (final tab in ['activity', 'files']) {
        for (final view in [
          drawer(owner: 'b', tab: tab, granted: false, action: denied),
          drawer(owner: 'b', tab: tab, online: false, action: denied),
          drawer(owner: null, tab: tab, action: denied),
        ]) {
          await mountPanel(tester, view);
          for (final label in [
            'plan-b',
            'agent-b',
            'job-b',
            'change-b.ts',
            'b.png',
            'ref-b.dart',
            'change-a.ts',
          ]) {
            expect(find.text(label), findsNothing);
          }
        }
      }
      expect(calls, 0);
    },
  );

  testWidgets(
    'drawer denial clears the whole projected context and signals once',
    (tester) async {
      int revoked = 0;
      await mountPanel(
        tester,
        drawer(
          owner: 'a',
          denied: () => revoked++,
          action: (_, _) async => throw const ClientFailure('grant_denied'),
        ),
      );
      expect(revoked, 1);
      for (final label in [
        'plan-a',
        'job-a',
        'a.png',
        'ref-a.dart',
        '最近文件变更',
      ]) {
        expect(find.text(label), findsNothing);
      }
      await mountPanel(
        tester,
        drawer(owner: 'b', action: (_, _) async => changesFor('b')),
      );
      expect(find.text('change-b.ts'), findsOneWidget);
    },
  );
}
