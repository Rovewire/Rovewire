import 'dart:async';
import 'dart:typed_data';

import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/local_agents.dart';
import 'package:rovewire_ui/rovewire_ui.dart';
import 'package:rovewire_ui/src/app/session_pane.dart'
    show SessionHeader, SessionSummary;
import 'package:rovewire_ui/src/catalog/catalog.dart';
import 'package:rovewire_ui/src/composer/composer.dart';
import 'package:rovewire_ui/src/settings/settings.dart';
import 'package:rovewire_ui/src/timeline/timeline.dart';
import 'package:rovewire_ui/src/workspace/workspace.dart';

import '../support/hub.dart';
import '../workspace/fixture.dart' show diff, respond, summary;

const _a = 'binding-a', _b = 'binding-b';
final _rail = find.byType(SessionSummary);
final _drawer = find.byType(DiagnosticsDrawer);
final _timeline = find.byType(ConversationTimeline);
final _input = find.descendant(
  of: find.byType(ConversationComposer),
  matching: find.byType(EditableText),
);
Finder _inside(Finder parent, String label) =>
    find.descendant(of: parent, matching: find.text(label, findRichText: true));

// Both bindings deliberately share the event sequence and media ID. Only the
// actual request target determines which task and change data the Hub returns.
void _context(Json session, String id) {
  session['viewId'] = 'view-$id';
  session['features'] = [
    ...strings(session['features']),
    'agent.list',
    'job.list',
    'changes.summary',
    'changes.diff',
  ];
  _operations(session)['resource.read'] = {'enabled': true};
  session['plan'] = {
    'items': [
      {'text': 'plan-$id', 'state': 'in_progress'},
    ],
  };
  session['rows'] = <Json>[
    {
      'kind': 'user',
      'cursor': '1',
      'text': 'source-$id [rovewire-ref:lib/ref-$id.dart#L14]',
    },
    for (var i = 2; i < 20; i++)
      {
        'kind': i.isEven ? 'assistant' : 'user',
        'cursor': '$i',
        'text': 'before-$id-$i',
      },
    {
      'kind': 'assistant',
      'cursor': '20',
      'text': 'output-$id',
      'media': [
        {
          'resourceId': 'plot',
          'type': 'image',
          'availability': 'available',
          'name': 'plot-$id.png',
        },
        {
          'resourceId': 'private',
          'type': 'file',
          'availability': 'restricted',
          'name': 'hidden.log',
        },
      ],
    },
    {
      'kind': 'event',
      'eventKey': 'workspace.changes',
      'cursor': '21',
      'value': {'seq': '20', 'lifetime': 'session'},
    },
    for (var i = 22; i <= 50; i++)
      {
        'kind': i.isEven ? 'user' : 'assistant',
        'cursor': '$i',
        'text': 'after-$id-$i',
      },
  ];
  session['cut'] = '50';
}

Json _operations(Json session) =>
    object(object(session['capabilities'])['operations']);

String _owner(Object? key) => switch (key) {
  _a => 'a',
  _b => 'b',
  _ => throw const ClientFailure('grant_denied'),
};

Json _uploaded(ClientRequest request) => {
  'name': request.body['name'],
  'resource_id': 'local-note',
  'sha256': request.body['sha256'],
  'bytes': 1,
  'kind': 'file',
  'media_type': 'application/octet-stream',
  'availability': 'available',
};

Json _changes(String id) => summary(
  files: [
    {
      'file_id': 'file-$id',
      'path': 'lib/change-$id.ts',
      'added': 27,
      'deleted': 8,
    },
  ],
);

Json _tasks(ClientRequest request) {
  final body = request.body, target = object(body['target']);
  final id = _owner(target['binding_id']);
  if (target['session_id'] != 'session-$id') {
    throw const ClientFailure('grant_denied');
  }
  return {
    'body': {
      'method': 'host_exchange',
      'data': {
        'revision': 3,
        'request_id': body['request_id'],
        'op': body['op'],
        'result': {
          if (body['op'] == 'agent.list')
            'agents': [
              {'agent_id': 'child', 'label': 'agent-$id', 'state': 'inactive'},
            ]
          else
            'jobs': [
              {
                'job_id': 'job',
                'kind': 'job-$id',
                'state': 'completed',
                'progress': 'progress-$id',
              },
            ],
        },
      },
    },
  };
}

const _models = <String, dynamic>{
  'result': {
    'models': [
      {'provider_id': 'local', 'model_id': 'Harbor', 'available': true},
    ],
  },
};

void _failure(Json session, {String code = 'model_unavailable'}) {
  session['model'] = {'provider_id': 'local', 'model_id': 'Atlas'};
  _operations(session)['model.list'] = {'enabled': true};
  session['rows'] = <Json>[
    {'kind': 'user', 'cursor': '1', 'text': 'original request'},
    {
      'kind': 'gap',
      'cursor': '2',
      'code': code,
      'failureTurnId': 'turn',
      'attemptId': 'attempt',
    },
    {
      'kind': 'turn',
      'cursor': '3',
      'turnId': 'turn',
      'attemptId': 'attempt',
      'status': 'failed',
    },
  ];
  session['cut'] = '3';
}

class _Flow {
  _Flow(this.t);
  final WidgetTester t;
  final hub = Hub();
  late final WorkbenchRuntime runtime;
  Handle? intercept;
  Json get a => hub.snapshots[_a]!;
  Json get b => hub.snapshots[_b]!;
  Finder row(String key) => _inside(
    find.byType(CatalogSidebar),
    string(hub.snapshots[key]!['title']),
  );
  EditableText get editor => t.widget<EditableText>(_input);
  ConversationTimeline get timeline =>
      t.widget<ConversationTimeline>(_timeline);

  FutureOr<Json?> _reply(ClientRequest request) {
    final delayed = intercept?.call(request);
    if (delayed != null) return delayed;
    final body = request.body;
    if (request.endpoint == Endpoint.upload) return _uploaded(request);
    if (request.endpoint == Endpoint.readResource &&
        const {'agent.list', 'job.list'}.contains(body['op'])) {
      return _tasks(request);
    }
    if (request.action == 'workspace') return respond('workspace', body);
    if (request.action == 'models' && body['action'] == 'catalog')
      return _models;
    if (request.action == 'changes' && body['seq'] == '20') {
      final id = _owner(request.key);
      if (body['action'] == 'diff') return diff(id: 'file-$id');
      if (body['action'] == 'summary') return _changes(id);
    }
    return null;
  }

  Future<void> start({
    double width = 1200,
    double? height,
    bool browse = false,
  }) async {
    hub.handle = _reply;
    objects(hub.catalog['workspaces']).single['canBrowseFiles'] = browse;
    for (final snapshot in [a, b]) {
      snapshot['attachmentPolicy'] = {'files': true, 'images': true};
    }
    runtime = WorkbenchRuntime(
      localAgents: localAgents,
      channel: hub,
      storage: MemoryStore(),
      platform: ClientPlatform(
        chooseFiles: () async => [
          PickedFile('note.txt', 1, () async => Uint8List.fromList([42])),
        ],
      ),
    );
    t.view.devicePixelRatio = 1;
    t.view.physicalSize = Size(width, height ?? (width <= 780 ? 844 : 760));
    addTearDown(t.view.reset);
    await t.pumpWidget(RovewireApp(runtime: runtime));
    await t.pumpAndSettle();
    expect(runtime.directory.online, isTrue);
  }

  Future<void> tap(Finder target) async {
    await t.tap(target);
    await t.pumpAndSettle();
  }

  Future<void> menu(String key, String option) async {
    await t.longPress(row(key));
    await t.pumpAndSettle();
    await tap(find.text(option));
  }

  Future<void> more(String label) async {
    await tap(
      find.descendant(
        of: find.byType(SessionHeader),
        matching: find.byTooltip('更多操作'),
      ),
    );
    await tap(find.text(label));
  }

  Future<void> inbox() => more('文件收发箱');

  Future<void> key(LogicalKeyboardKey key) async {
    await t.sendKeyEvent(key);
    await t.pumpAndSettle();
  }

  Future<void> escape() => key(LogicalKeyboardKey.escape);

  Future<FocusNode> tabTo(Finder control) async {
    final visited = <FocusNode?>{};
    final focused = find.descendant(
      of: control,
      matching: find.byElementPredicate(
        (e) => e == FocusManager.instance.primaryFocus?.context,
      ),
    );
    while (focused.evaluate().isEmpty) {
      expect(
        visited.add(FocusManager.instance.primaryFocus),
        isTrue,
        reason: 'Tab traversal skipped $control',
      );
      await key(LogicalKeyboardKey.tab);
    }
    return FocusManager.instance.primaryFocus!;
  }

  void selected(String key) {
    expect(runtime.sessions.current?.key, key);
    expect(runtime.sessions.subscriptions.owns(key), isTrue);
    expect(
      _inside(find.byType(SessionHeader), string(hub.snapshots[key]!['title'])),
      findsOneWidget,
    );
  }

  Future<void> finish() async {
    expect(hub.count('submit'), 0);
    for (final request in hub.requests.where((r) => r.action == 'models')) {
      expect(request.body, {'action': 'catalog'});
    }
    expect(runtime.sessions.pending, isFalse);
    await t.pumpWidget(const SizedBox.shrink());
    await t.pumpAndSettle();
    expect(t.takeException(), isNull);
  }
}

void main() {
  for (final width in [812.0, 1080.0, 1440.0]) {
    testWidgets(
      'the focused workspace retains its tab and a left toggle at $width',
      (t) async {
        final f = _Flow(t);
        _context(f.a, 'a');
        await f.start(width: width, browse: true);
        await f.tap(f.row(_a));
        await f.tap(find.byTooltip('工作面板'));
        if (width == 1440) await f.tap(find.byTooltip('展开工作栏'));
        final panel = find.byType(WorkspacePanel);
        expect(t.widget<WorkspacePanel>(panel).expanded, isTrue);
        final state = t.element(panel);
        final files = _inside(panel, 'README.md');
        expect(files, findsOneWidget);
        final reads = f.hub.count('workspace');
        await f.tap(find.byTooltip('收起侧栏'));
        expect(t.element(panel), same(state));
        expect(files, findsOneWidget);
        await f.tap(find.byTooltip('展开侧栏').hitTestable());
        expect(t.element(panel), same(state));
        expect(t.widget<WorkspacePanel>(panel).expanded, isTrue);
        expect(files, findsOneWidget);
        expect(f.hub.count('workspace'), reads);
        await f.finish();
      },
    );
  }

  testWidgets(
    'rapidly reversing the catalog via keyboard keeps the right panel and its card',
    (t) async {
      final f = _Flow(t);
      _context(f.a, 'a');
      await f.start(width: 1260, browse: true);
      await f.tap(f.row(_a));
      await f.tap(find.byTooltip('工作面板'));
      final panel = find.byType(WorkspacePanel);
      final right = t.getRect(panel), card = t.getRect(_rail);
      final current = t.element(_rail);
      for (final hidden in [true, false, true, false]) {
        await t.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
        await t.sendKeyEvent(LogicalKeyboardKey.keyB);
        await t.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
        await t.pump();
        await t.pump(const Duration(milliseconds: 74));
        expect(find.byTooltip('展开侧栏'), hidden ? findsOneWidget : findsNothing);
        expect(t.element(_rail), same(current));
        expect(t.getRect(panel), right);
        expect(t.getRect(_rail), card);
      }
      await t.pumpAndSettle();
      expect(find.byTooltip('收起侧栏').hitTestable(), findsOneWidget);
      await f.finish();
    },
  );

  for (final surface in ['rail', 'tool', 'card', 'floating', 'threshold']) {
    testWidgets('left toggle preserves the $surface on both clicks', (t) async {
      final f = _Flow(t);
      _context(f.a, 'a');
      final width = switch (surface) {
        'floating' => 1000.0,
        'threshold' => 1080.0,
        _ => 1260.0,
      };
      await f.start(width: width, browse: true);
      await f.tap(f.row(_a));
      if (surface == 'tool') await f.tap(find.byTooltip('关闭摘要'));
      if (surface == 'floating') await f.tap(find.byTooltip('摘要'));
      if (surface == 'tool' || surface == 'card') {
        await f.tap(find.byTooltip('工作面板'));
      }
      final panel = find.byType(WorkspacePanel);
      final targets = [
        find.byTooltip(surface == 'tool' ? '摘要' : '关闭摘要'),
        if (surface != 'tool') _rail,
        if (surface == 'tool' || surface == 'card') panel,
      ];
      final before = {
        for (final item in targets) item: (t.element(item), t.getRect(item)),
      };
      final timeline = t.element(_timeline);
      final reads = f.hub.count('workspace');
      void unchanged() {
        for (final entry in before.entries) {
          expect(entry.key, findsOneWidget);
          expect(t.element(entry.key), same(entry.value.$1));
          expect(t.getRect(entry.key), entry.value.$2);
        }
        expect(t.element(_timeline), same(timeline));
        expect(f.hub.count('workspace'), reads);
      }

      for (final close in [true, false]) {
        final trigger = find.byTooltip(close ? '收起侧栏' : '展开侧栏');
        final pointer = await t.startGesture(t.getCenter(trigger));
        await t.pump(const Duration(milliseconds: 70));
        unchanged();
        await pointer.up();
        await t.pump();
        await t.pump(const Duration(milliseconds: 100));
        unchanged();
        await t.pumpAndSettle();
        expect(
          find.byTooltip(close ? '展开侧栏' : '收起侧栏').hitTestable(),
          findsOneWidget,
        );
        unchanged();
      }
      await f.finish();
    });
  }

  testWidgets(
    'portrait panels travel a few pixels both ways and release interaction before exit',
    (t) async {
      final f = _Flow(t);
      _context(f.a, 'a');
      await f.start(width: 489, height: 611, browse: true);
      double opacity(Finder target) =>
          t.element(target).findAncestorWidgetOfExactType<Opacity>()!.opacity;
      Future<void> mid(Finder target) async {
        await t.pump();
        await t.pump(const Duration(milliseconds: 72));
        expect(target, findsOneWidget);
        expect(opacity(target), inExclusiveRange(0, 1));
      }

      await t.tap(f.row(_a));
      await mid(find.byType(CatalogSidebar));
      await t.pumpAndSettle();
      expect(find.byType(CatalogSidebar), findsNothing);
      final timeline = t.element(_timeline);
      await t.tap(find.byTooltip('摘要'));
      await mid(_rail);
      final entering = t.getRect(_rail);
      await t.pumpAndSettle();
      final card = t.getRect(_rail);
      expect(card.width, lessThanOrEqualTo(336));
      expect(card.right, closeTo(479, .01));
      expect(card.top, greaterThanOrEqualTo(48));
      expect(card.bottom, lessThanOrEqualTo(590));
      expect(card.top - entering.top, inExclusiveRange(0, 8));
      expect(find.byTooltip('关闭摘要'), findsOneWidget);
      expect(_inside(_rail, '摘要'), findsNothing);
      await t.tapAt(const Offset(32, 160));
      await mid(_rail);
      expect(card.top - t.getTopLeft(_rail).dy, inExclusiveRange(0, 8));
      expect(_inside(_rail, 'plan-a').hitTestable(), findsNothing);
      await t.pumpAndSettle();
      expect(_rail, findsNothing);
      await t.tap(find.byTooltip('摘要'));
      await t.pumpAndSettle();
      await t.binding.handlePopRoute();
      await mid(_rail);
      await t.pumpAndSettle();
      expect(_rail, findsNothing);
      expect(t.element(_timeline), same(timeline));

      final panel = find.byType(WorkspacePanel);
      await t.tap(find.byTooltip('工作面板'));
      await mid(panel);
      final incoming = t.getTopLeft(panel).dx;
      await t.pumpAndSettle();
      final open = t.getTopLeft(panel).dx;
      expect(incoming - open, inExclusiveRange(0, 13));
      await t.tap(find.byTooltip('收起工作栏'));
      await mid(panel);
      expect(t.getTopLeft(panel).dx - open, inExclusiveRange(0, 13));
      expect(find.byTooltip('收起工作栏').hitTestable(), findsNothing);
      await t.pumpAndSettle();
      expect(panel, findsNothing);
      expect(t.element(_timeline), same(timeline));
      await t.tap(find.byTooltip('返回会话列表'));
      await mid(find.byType(CatalogSidebar));
      await t.pumpAndSettle();
      expect(f.row(_a).hitTestable(), findsOneWidget);
      await f.finish();
    },
  );

  testWidgets(
    'summary moves continuously between dock and card without collapsing the conversation',
    (t) async {
      final f = _Flow(t);
      _context(f.a, 'a');
      await f.start(width: 1160);
      await f.tap(f.row(_a));
      final dock = t.getRect(_rail);
      final timeline = t.element(_timeline);
      final original = t.element(_rail);
      final wide = t.getSize(_timeline).width;
      await t.tap(find.descendant(of: _rail, matching: find.byTooltip('工作面板')));
      await t.pump();
      expect(t.getRect(_rail).right, closeTo(dock.right, 1));
      await t.pump(const Duration(milliseconds: 86));
      final opening = t.getRect(_rail);
      await t.pumpAndSettle();
      final card = t.getRect(_rail);
      final narrow = t.getSize(_timeline).width;
      expect(card.right, lessThan(dock.right));
      expect(opening.right, inExclusiveRange(card.right, dock.right));
      expect(opening.top, inExclusiveRange(dock.top, card.top));
      expect(opening.height, inExclusiveRange(card.height, dock.height));
      expect(_inside(find.byType(WorkspacePanel), '上下文'), findsOneWidget);
      final press = await t.startGesture(t.getCenter(find.byTooltip('收起工作栏')));
      await t.pump(const Duration(milliseconds: 315));
      expect(t.getRect(_rail), card);
      await press.up();
      await t.pump();
      var last = card.right, previous = narrow;
      for (var i = 0; i < 6; i++) {
        await t.pump(const Duration(milliseconds: 32));
        expect(t.element(_rail), same(original));
        final current = t.getRect(_rail);
        expect(current.right, greaterThan(last));
        expect(current.right, lessThan(dock.right));
        last = current.right;
        final width = t.getSize(_timeline).width;
        expect(width, inInclusiveRange(previous, wide));
        previous = width;
        expect(t.element(_timeline), same(timeline));
        expect(
          t.element(_rail).findAncestorWidgetOfExactType<Opacity>()!.opacity,
          1,
        );
      }
      await t.pumpAndSettle();
      expect(t.getRect(_rail), dock);
      expect(find.byType(WorkspacePanel), findsNothing);
      expect(t.getSize(_timeline).width, wide);
      await f.finish();
    },
  );

  testWidgets(
    'reversing a workspace transition retains summary, draft and scroll, reduced motion settles at once',
    (t) async {
      final f = _Flow(t);
      _context(f.a, 'a');
      await f.start(width: 1260);
      await f.tap(f.row(_a));
      await t.enterText(_input, '未发送的测绘记录');
      await t.pumpAndSettle();
      final scroll = find
          .descendant(of: _rail, matching: find.byType(Scrollable))
          .first;
      final original = t.state<ScrollableState>(scroll);
      final dock = t.getRect(_rail);
      final header = t.widget<SessionHeader>(find.byType(SessionHeader));
      header.onFiles();
      await t.pump();
      await t.pump(const Duration(milliseconds: 98));
      final going = t.getRect(_rail);
      expect(going.right, lessThan(dock.right));
      await t.tap(find.byTooltip('收起工作栏'));
      await t.pump();
      expect(t.getRect(_rail).right, closeTo(going.right, .1));
      await t.pump(const Duration(milliseconds: 54));
      final back = t.getRect(_rail);
      expect(back.right, inExclusiveRange(going.right, dock.right));
      t.widget<SessionHeader>(find.byType(SessionHeader)).onFiles();
      await t.pump();
      expect(t.getRect(_rail).right, closeTo(back.right, .1));
      await t.pumpAndSettle();
      expect(t.state<ScrollableState>(scroll), same(original));
      final card = t.getRect(_rail);
      expect(card.right, lessThan(going.right));
      await f.runtime.preferences.update({
        'appearance': {'reduced': true},
      });
      await t.pumpAndSettle();
      await t.tap(find.byTooltip('收起工作栏'));
      await t.pump();
      expect(t.getRect(_rail), dock);
      await t.pump();
      expect(find.byType(WorkspacePanel), findsNothing);
      await t.tap(find.descendant(of: _rail, matching: find.byTooltip('工作面板')));
      await t.pump();
      expect(t.getRect(_rail), card);
      expect(t.state<ScrollableState>(scroll), same(original));
      expect(t.widget<EditableText>(_input).controller.text, '未发送的测绘记录');
      await f.finish();
    },
  );

  testWidgets(
    'a docked summary floats alongside the file tree and returns to the rail',
    (t) async {
      final f = _Flow(t);
      _context(f.a, 'a');
      await f.start(width: 1440, browse: true);
      await f.tap(f.row(_a));
      expect(t.widget<SessionSummary>(_rail).docked, isTrue);
      await f.tap(find.descendant(of: _rail, matching: find.byTooltip('工作面板')));
      expect(t.widget<SessionSummary>(_rail).docked, isFalse);
      final panel = find.byType(WorkspacePanel);
      expect(t.getRect(_rail).right, lessThan(t.getRect(panel).left));
      await f.tap(find.byTooltip('收起工作栏'));
      expect(t.widget<SessionSummary>(_rail).docked, isTrue);
      expect(panel, findsNothing);
      await f.tap(find.byTooltip('关闭摘要'));
      await f.tap(find.byTooltip('工作面板'));
      expect(_rail, findsNothing);
      await f.tap(find.byTooltip('摘要'));
      expect(t.widget<SessionSummary>(_rail).docked, isFalse);
      await f.escape();
      expect(_rail, findsNothing);
      expect(panel, findsOneWidget);
      await f.tap(find.byTooltip('收起工作栏'));
      expect(_rail, findsNothing);
      await f.finish();
    },
  );

  testWidgets(
    'header and current row share the inbox, separate from the file tree',
    (t) async {
      final f = _Flow(t);
      await f.start(browse: true);
      await f.tap(f.row(_a));
      await t.enterText(_input, '保留未发送的草稿');
      await f.inbox();
      await f.tap(_inside(_drawer, '添加文件'));
      expect(_inside(_drawer, '已选 1 / 8'), findsOneWidget);
      expect(
        f.runtime.sessions.attachments.single['resource_id'],
        'local-note',
      );
      final toggle = find.descendant(
        of: _drawer,
        matching: find.byTooltip('note.txt'),
      );
      await f.tap(toggle);
      expect(f.runtime.sessions.attachments, isEmpty);
      await f.escape();
      expect(_drawer, findsNothing);

      await f.menu(_a, '文件收发箱');
      f.selected(_a);
      expect(_inside(_drawer, '收发箱'), findsOneWidget);
      expect(_inside(_drawer, 'note.txt'), findsOneWidget);
      expect(find.byType(WorkspacePanel), findsNothing);
      expect(f.hub.count('workspace'), 0);
      await f.tap(toggle);
      await f.tap(find.byTooltip('关闭文件收发箱'));
      expect(_drawer, findsNothing);
      expect(f.editor.controller.text, '保留未发送的草稿');
      expect(
        f.runtime.sessions.attachments.single['resource_id'],
        'local-note',
      );
      expect(
        f.hub.requests.where((r) => r.endpoint == Endpoint.upload),
        hasLength(1),
      );
      await f.tap(find.byTooltip('工作面板'));
      expect(_inside(find.byType(WorkspacePanel), 'README.md'), findsOneWidget);
      expect(
        f.hub.requests.singleWhere((r) => r.action == 'workspace').key,
        _a,
      );
      await f.finish();
    },
  );

  testWidgets(
    'read-only B has file context from both menus without tree or upload access',
    (t) async {
      final f = _Flow(t);
      _context(f.b, 'b');
      f.b['mode'] = f.hub.rows.last['mode'] = 'read';
      await f.start();
      await f.tap(f.row(_a));
      await f.inbox();
      await f.tap(_inside(_drawer, '添加文件'));
      expect(_inside(_drawer, 'note.txt'), findsOneWidget);
      await f.tap(find.byTooltip('关闭文件收发箱'));
      await f.menu(_b, '文件收发箱');
      for (final header in [false, true]) {
        if (header) await f.inbox();
        f.selected(_b);
        expect(f.runtime.sessions.writable, isFalse);
        for (final label in [
          '收发箱',
          '附件与引用',
          '输出内容',
          'ref-b.dart',
          'plot-b.png',
          'change-b.ts',
        ]) {
          expect(_inside(_drawer, label), findsOneWidget, reason: label);
        }
        for (final label in [
          '添加文件',
          'note.txt',
          'hidden.log',
          'plan-b',
          'job-b',
          'agent-b',
        ]) {
          expect(_inside(_drawer, label), findsNothing, reason: label);
        }
        expect(f.runtime.sessions.attachments, isEmpty);
        expect(f.runtime.files.inbox, isEmpty);
        expect(find.byType(WorkspacePanel), findsNothing);
        await f.tap(find.byTooltip('关闭文件收发箱'));
      }
      expect(f.hub.count('workspace'), 0);
      expect(
        f.hub.requests.where((r) => r.endpoint == Endpoint.upload),
        hasLength(1),
      );
      await f.finish();
    },
  );

  testWidgets(
    'B summary ignores delayed A tasks and locates B change and diff',
    (t) async {
      final f = _Flow(t);
      _context(f.a, 'a');
      _context(f.b, 'b');
      final delayed = Completer<Json>(), changes = Completer<Json>();
      late ClientRequest first;
      f.intercept = (r) {
        if (r.key == _a && r.body['action'] == 'summary') return changes.future;
        if (r.body['op'] == 'job.list' &&
            object(r.body['target'])['binding_id'] == _a) {
          first = r;
          return delayed.future;
        }
        return null;
      };
      await f.start();
      await f.tap(f.row(_a));
      expect(t.widget<SessionSummary>(_rail).docked, isTrue);
      expect(_inside(_rail, 'plan-a'), findsOneWidget);
      expect(
        f.hub.requests.any((r) => r.key == _a && r.body['action'] == 'summary'),
        isTrue,
      );
      await f.escape();
      await f.menu(_b, '会话详情');
      f.selected(_b);
      expect(_inside(_rail, '摘要'), findsOneWidget);
      delayed.complete(_tasks(first));
      changes.complete(_changes('a'));
      await t.pumpAndSettle();
      for (final label in ['来源', '输出内容', '最近文件变更', '任务计划', '子代理', '后台任务']) {
        expect(_inside(_rail, label), findsOneWidget, reason: label);
      }
      for (final label in [
        'plan-b',
        'agent-b',
        'job-b',
        'progress-b',
        'ref-b.dart',
        'plot-b.png',
        'change-b.ts',
      ]) {
        expect(_inside(_rail, label), findsOneWidget, reason: label);
        expect(_inside(_rail, label.replaceFirst('-b', '-a')), findsNothing);
      }
      expect(_inside(_rail, 'hidden.log'), findsNothing);
      expect(_inside(_rail, '收发箱'), findsNothing);
      for (final op in ['agent.list', 'job.list']) {
        final reads = f.hub.requests.where((r) => r.body['op'] == op);
        expect(reads.map((r) => r.body['target']), [
          {'binding_id': _a, 'session_id': 'session-a'},
          {'binding_id': _b, 'session_id': 'session-b'},
        ]);
      }
      final change = _inside(_rail, 'change-b.ts');
      await t.ensureVisible(change);
      await f.tap(change);
      expect(_rail, findsNothing);
      expect(_inside(_timeline, 'change-b.ts'), findsOneWidget);
      expect(_inside(_timeline, '+const start = anchor ?? 0;'), findsOneWidget);
      final diffRead = f.hub.requests.singleWhere(
        (r) => r.body['action'] == 'diff',
      );
      expect(diffRead.key, _b);
      expect(diffRead.body, {'action': 'diff', 'seq': '20', 'index': 0});
      await f.finish();
    },
  );

  for (final width in [1200.0, 390.0, 340.0]) {
    testWidgets(
      'session header opens its summary at width $width and returns to the source',
      (t) async {
        final f = _Flow(t);
        _context(f.a, 'a');
        await f.start(width: width);
        await f.tap(f.row(_a));
        expect(f.timeline.timelineController!.following, isTrue);
        if (width == 340) {
          await f.more('摘要');
        } else if (width < 1008) {
          await f.tap(find.byTooltip('摘要'));
        }
        expect(t.widget<SessionSummary>(_rail).docked, width == 1200);
        expect(
          _inside(_rail, '摘要'),
          width == 1200 ? findsOneWidget : findsNothing,
        );
        expect(find.byType(WorkspacePanel), findsNothing);
        expect(_inside(_rail, 'plan-a'), findsOneWidget);
        expect(_inside(_rail, 'job-a'), findsOneWidget);
        final source = _inside(_rail, 'ref-a.dart');
        await t.ensureVisible(source);
        await f.tap(source);
        expect(_rail, findsNothing);
        expect(f.timeline.timelineController!.following, isFalse);
        final text = _inside(
          _timeline,
          'source-a [rovewire-ref:lib/ref-a.dart#L14]',
        );
        final y = t.getTopLeft(text).dy;
        expect(t.getRect(_timeline).contains(t.getCenter(text)), isTrue);
        await f.inbox();
        expect(_inside(_drawer, 'plot-a.png'), findsOneWidget);
        if (width == 340) {
          await t.binding.handlePopRoute();
          await t.pumpAndSettle();
        } else {
          await f.escape();
        }
        expect(_drawer, findsNothing);
        f.selected(_a);
        expect(t.getTopLeft(text).dy, closeTo(y, 1));
        await f.inbox();
        await f.tap(find.byTooltip('在对话中定位 plot-a.png'));
        expect(_drawer, findsNothing);
        final output = _inside(_timeline, 'output-a');
        expect(
          output,
          findsOneWidget,
          reason:
              'Expected cursor 20, got ${f.timeline.timelineController!.readBookmark()} '
              'at ${f.timeline.controller.position}',
        );
        expect(t.getRect(_timeline).contains(t.getCenter(output)), isTrue);
        expect(f.timeline.timelineController!.following, isFalse);
        if (width == 1200) {
          final top = t.getTopLeft(output).dy;
          await f.tap(f.row(_b));
          expect(output, findsNothing);
          await f.tap(f.row(_a));
          f.selected(_a);
          expect(t.getTopLeft(output).dy, closeTo(top, 1));
          expect(f.timeline.timelineController!.following, isFalse);
        }
        await f.finish();
      },
    );
  }

  testWidgets(
    'the overflow menu exposes one named button without a duplicate hint',
    (t) async {
      final f = _Flow(t);
      await f.start(width: 1200);
      await f.tap(f.row(_a));
      final menu = find.bySemanticsLabel('更多操作');
      expect(menu, findsOneWidget);
      final node = t.getSemantics(menu);
      expect(node.label, '更多操作');
      expect(node.tooltip, isEmpty);
      t.semantics.tap(find.semantics.byLabel('更多操作'));
      await t.pumpAndSettle();
      expect(find.text('会话诊断'), findsOneWidget);
      await f.escape();
      await f.finish();
    },
  );

  for (final (width, opener, title) in [
    (1200.0, '摘要', '摘要'),
    (1200.0, '更多操作', '文件收发箱'),
    (340.0, '更多操作', '摘要'),
  ]) {
    testWidgets(
      'Escape returns keyboard focus to $opener after $title at $width',
      (t) async {
        final f = _Flow(t);
        await f.start(width: width);
        await f.tap(f.row(_a));
        final trigger = await f.tabTo(
          find.descendant(
            of: find.byType(SessionHeader),
            matching: find.byTooltip(opener),
          ),
        );
        await f.key(LogicalKeyboardKey.enter);
        if (opener == '更多操作') {
          expect(find.text(title), findsOneWidget);
          await f.tabTo(
            find.ancestor(
              of: find.text(title),
              matching: find.byType(RwAction),
            ),
          );
          await f.key(LogicalKeyboardKey.enter);
        }
        final surface = title == '摘要' ? _rail : _drawer;
        expect(surface, findsOneWidget);
        if (width == 340) {
          expect(t.widget<SessionSummary>(_rail).docked, isFalse);
        } else {
          expect(_inside(surface, title), findsOneWidget);
        }
        expect(trigger.hasFocus, isFalse);
        await f.escape();
        expect(surface, findsNothing);
        expect(FocusManager.instance.primaryFocus, same(trigger));
        await f.finish();
      },
    );
  }

  testWidgets(
    'a superseded B inbox cannot cover A, and an empty B summary has no A context',
    (t) async {
      final f = _Flow(t);
      _context(f.a, 'a');
      await f.start();
      await f.tap(f.row(_a));
      await t.enterText(_input, '仅本端的 A 草稿');
      final slow = Completer<Json>();
      f.intercept = (r) =>
          r.key == _b && r.action == 'snapshot' ? slow.future : null;
      await f.menu(_b, '文件收发箱');
      expect(f.runtime.sessions.selecting, isTrue);
      expect(_drawer, findsNothing);
      await f.tap(f.row(_a));
      slow.complete({'session': f.b});
      await t.pumpAndSettle();
      f.selected(_a);
      expect(_drawer, findsNothing);
      expect(f.editor.controller.text, '仅本端的 A 草稿');

      f.intercept = null;
      await f.menu(_b, '会话详情');
      f.selected(_b);
      expect(_inside(_rail, '当前会话'), findsOneWidget);
      expect(_inside(_rail, '示例项目'), findsOneWidget);
      for (final label in ['任务计划', '子代理', '后台任务', '来源', '输出内容', '最近文件变更']) {
        expect(_inside(_rail, label), findsNothing);
      }
      await f.tap(find.byTooltip('关闭摘要'));
      expect(f.editor.controller.text, isEmpty);
      await f.finish();
    },
  );

  for (final option in ['会话详情', '文件收发箱']) {
    testWidgets(
      'workspace revocation clears $option before catalog refresh completes',
      (t) async {
        final f = _Flow(t);
        _context(f.a, 'a');
        f.hub.status['connections'] = {
          'directories': [
            {'id': 'workspace-a', 'path': '/work'},
          ],
        };
        final catalog = Completer<Json>(), upload = Completer<Json>();
        await f.start();
        await f.tap(f.row(_a));
        await f.menu(_a, option);
        final surface = option == '文件收发箱' ? _drawer : _rail;
        expect(_inside(surface, 'ref-a.dart'), findsOneWidget);
        expect(_inside(surface, 'change-a.ts'), findsOneWidget);
        final revoked = {
          ...f.hub.status,
          'connections': {'directories': <Json>[]},
        };
        f.intercept = (r) => switch (r.endpoint) {
          Endpoint.status => revoked,
          Endpoint.catalog => catalog.future,
          Endpoint.upload => upload.future,
          _ => null,
        };
        if (option == '文件收发箱') {
          await f.tap(_inside(surface, '添加文件'));
          expect(f.runtime.files.uploading, isTrue);
        } else {
          expect(_inside(surface, 'job-a'), findsOneWidget);
        }
        final before = f.hub.requests.length;
        f.hub.emit('status.changed', revoked);
        await t.pumpAndSettle();
        expect(
          f.hub.requests
              .skip(before)
              .any((r) => r.endpoint == Endpoint.catalog),
          isTrue,
        );
        void cleared() {
          expect(f.runtime.sessions.current, isNull);
          expect(f.runtime.sessions.subscriptions.owns(_a), isFalse);
          expect(f.runtime.tasks.value, isNull);
          expect(f.runtime.files.inbox, isEmpty);
          expect(f.runtime.sessions.attachments, isEmpty);
          expect(find.byType(WorkspaceContext), findsNothing);
          expect(find.byType(ConversationComposer), findsNothing);
          for (final label in [
            '添加文件',
            'ref-a.dart',
            'plot-a.png',
            'plan-a',
            'job-a',
            'change-a.ts',
            'note.txt',
          ]) {
            expect(find.text(label), findsNothing, reason: label);
          }
        }

        cleared();
        f.intercept = null;
        if (option == '文件收发箱') {
          final request = f.hub.requests.singleWhere(
            (r) => r.endpoint == Endpoint.upload,
          );
          upload.complete(_uploaded(request));
        }
        catalog.complete({
          ...f.hub.catalog,
          'workspaces': <Json>[],
          'sessions': <Json>[],
        });
        await t.pumpAndSettle();
        cleared();
        expect(
          f.hub.requests
              .skip(before)
              .where((r) => !r.isRead && r.endpoint != Endpoint.subscribe),
          isEmpty,
        );
        await f.finish();
      },
    );
  }

  testWidgets(
    'failed turn opens only the current model catalog and Escape restores editing',
    (t) async {
      final f = _Flow(t);
      _failure(f.a);
      await f.start();
      await f.tap(f.row(_a));
      await t.enterText(_input, '不自动重发');
      await t.pumpAndSettle();
      expect(f.editor.focusNode.hasFocus, isTrue);
      expect(_inside(_timeline, '当前模型不可用，请切换到可用模型。'), findsOneWidget);
      expect(f.hub.count('models'), 0);
      final before = f.hub.requests.length;
      await f.tap(_inside(_timeline, '切换模型'));
      final option = find.text('Harbor');
      expect(option, findsOneWidget);
      expect(FocusScope.of(t.element(option)).hasFocus, isTrue);
      expect(f.editor.focusNode.hasFocus, isFalse);
      await f.escape();
      expect(option, findsNothing);
      final read = f.hub.requests.skip(before).single;
      expect(read.key, _a);
      expect(read.action, 'models');
      expect(read.body, {'action': 'catalog'});
      expect(f.editor.controller.text, '不自动重发');
      expect(f.editor.focusNode.hasFocus, isTrue);
      await f.finish();
    },
  );

  testWidgets(
    'model read error retries only on demand, and a late catalog cannot cross sessions',
    (t) async {
      final f = _Flow(t);
      _failure(f.a);
      _failure(f.b);
      _operations(f.b)['model.select'] = {'enabled': false};
      final retry = Completer<Json>();
      f.intercept = (r) {
        if (r.action != 'models') return null;
        if (f.hub.count('models') == 1) throw const ClientFailure('timeout');
        return retry.future;
      };
      await f.start();
      await f.tap(f.row(_a));
      await f.tap(_inside(_timeline, '切换模型'));
      expect(find.text('暂时无法读取可用选项。'), findsOneWidget);
      expect(f.hub.count('models'), 1);
      await f.tap(find.text('重试'));
      expect(f.hub.count('models'), 2);
      await f.escape();
      await f.tap(f.row(_b));
      retry.complete(_models);
      await t.pumpAndSettle();
      f.selected(_b);
      expect(find.text('Harbor'), findsNothing);
      expect(_inside(_timeline, '当前模型不可用，请切换到可用模型。'), findsOneWidget);
      expect(_inside(_timeline, '切换模型'), findsNothing);
      expect(
        f.hub.requests.where((r) => r.action == 'models').map((r) => r.key),
        [_a, _a],
      );
      await f.finish();
    },
  );

  testWidgets(
    'a model grant lost during a catalog read retires both the picker and the action',
    (t) async {
      final f = _Flow(t);
      _failure(f.a);
      final catalog = Completer<Json>();
      f.intercept = (r) => r.action == 'models' ? catalog.future : null;
      await f.start();
      await f.tap(f.row(_a));
      await f.tap(_inside(_timeline, '切换模型'));
      expect(find.text('正在读取…'), findsOneWidget);
      f.hub.snapshots[_a] = {
        ...f.a,
        'generation': 2,
        'capabilities': {
          'operations': {
            ..._operations(f.a),
            'model.list': {'enabled': false},
          },
        },
      };
      f.hub.emit('changed', {'binding_id': _a});
      await t.pumpAndSettle();
      f.selected(_a);
      expect(_inside(_timeline, '切换模型'), findsNothing);
      expect(find.text('正在读取…'), findsNothing);
      catalog.complete(_models);
      await t.pumpAndSettle();
      expect(find.text('Harbor'), findsNothing);
      expect(f.hub.count('models'), 1);
      await f.finish();
    },
  );

  testWidgets(
    'authentication, mismatched attempts and read-only sessions never offer model recovery',
    (t) async {
      final f = _Flow(t);
      _failure(f.a, code: 'authentication');
      _failure(f.b);
      f.b['mode'] = f.hub.rows.last['mode'] = 'read';
      await f.start();
      await f.tap(f.row(_a));
      expect(_inside(_timeline, '当前账号未通过验证。请重新登录或更新凭据后再试。'), findsOneWidget);
      expect(_inside(_timeline, '切换模型'), findsNothing);
      final rows = objects(f.a['rows']);
      f.hub.snapshots[_a] = {
        ...f.a,
        'generation': 2,
        'rows': [
          rows.first,
          {...rows[1], 'code': 'model_unavailable'},
          {...rows.last, 'attemptId': 'different'},
        ],
      };
      f.hub.emit('changed', {'binding_id': _a});
      await t.pumpAndSettle();
      expect(_inside(_timeline, '本轮执行失败。'), findsOneWidget);
      expect(_inside(_timeline, '切换模型'), findsNothing);
      await f.tap(f.row(_b));
      f.selected(_b);
      expect(_inside(_timeline, '当前模型不可用，请切换到可用模型。'), findsOneWidget);
      expect(_inside(_timeline, '切换模型'), findsNothing);
      expect(f.hub.count('models'), 0);
      await f.finish();
    },
  );
}
