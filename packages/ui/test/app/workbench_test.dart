import 'dart:async';
import 'package:flutter_test/flutter_test.dart';
import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:rovewire_ui/local_agents.dart';
import 'package:rovewire_ui/rovewire_ui.dart';
import 'package:rovewire_ui/src/app/session_pane.dart'
    show SessionHeader, OpeningSession;
import 'package:rovewire_ui/src/catalog/catalog.dart';
import 'package:rovewire_ui/src/composer/composer.dart';
import 'package:rovewire_ui/src/design/material.dart' show Tooltip;
import 'package:rovewire_ui/src/settings/settings.dart';
import 'package:rovewire_ui/src/timeline/timeline.dart';
import '../support/hub.dart';

void main() {
  late Hub hub;
  late MemoryStore store;
  late WorkbenchRuntime runtime;
  Future<void> run(
    WidgetTester t, {
    Size size = const Size(1200, 760),
    void Function(Hub)? prepare,
    MemoryStore? prior,
    ClientPlatform platform = const ClientPlatform(),
    DesktopBar? desktopBar,
    bool continuous = false,
  }) async {
    hub = Hub();
    prepare?.call(hub);
    store = prior ?? MemoryStore();
    runtime = WorkbenchRuntime(
      localAgents: localAgents,
      channel: hub,
      storage: store,
      platform: platform,
    );
    t.view.devicePixelRatio = 1;
    t.view.physicalSize = size;
    addTearDown(t.view.reset);
    await t.pumpWidget(RovewireApp(runtime: runtime, desktopBar: desktopBar));
    if (continuous) {
      await t.pump();
      await t.pump(const Duration(milliseconds: 480));
      await t.pump();
    } else {
      await t.pumpAndSettle();
    }
    expect(runtime.directory.online, true);
  }

  Future<void> end(WidgetTester t) async {
    await t.pumpWidget(const SizedBox.shrink());
    await t.pumpAndSettle();
    expect(t.takeException(), isNull);
  }

  Future<void> open(WidgetTester t) async {
    await t.tap(find.text('在工作区中恢复草稿').first);
    await t.pumpAndSettle();
    expect(runtime.sessions.current?.key, 'binding-a');
    expect(find.byType(ConversationTimeline), findsOneWidget);
  }

  Finder sidebarRow(String title) => find.descendant(
    of: find.byType(CatalogSidebar),
    matching: find.text(title),
  );

  Finder input() => find.descendant(
    of: find.byType(ConversationComposer),
    matching: find.byType(EditableText),
  );

  testWidgets('folder plus dispatches one managed workspace request', (
    t,
  ) async {
    late WorkbenchCommands commands;
    final pick = Completer<Map<String, dynamic>>();
    await run(
      t,
      prepare: (h) {
        h.status['connections'] = <String, dynamic>{};
        h.handle = (request) =>
            request.endpoint == Endpoint.connections ? pick.future : null;
      },
      desktopBar: (_, actions) {
        commands = actions;
        return const SizedBox.shrink();
      },
    );
    expect(commands.sidebarToolsVisible, isTrue);
    await t.tap(find.byTooltip('添加工作区'));
    await t.pump();
    await t.tap(find.byTooltip('添加工作区'));
    await t.pump();
    final requests = hub.requests.where(
      (r) => r.endpoint == Endpoint.connections,
    );
    expect(requests.single.body['action'], 'workspace');
    pick.complete({});
    await t.pumpAndSettle();
    await t.tap(find.byTooltip('收起侧栏'));
    await t.pumpAndSettle();
    expect(commands.sidebarToolsVisible, isFalse);
    await end(t);
  });

  testWidgets('folder plus opens the existing workspace flow', (t) async {
    await run(
      t,
      prepare: (h) {
        h.catalog['importScopes'] = <String, dynamic>{'pi': 'existing'};
      },
    );
    await t.tap(find.byTooltip('添加工作区'));
    await t.pumpAndSettle();
    expect(find.text('添加工作目录'), findsOneWidget);
    await end(t);
  });

  for (final phone in [false, true]) {
    testWidgets(
      'More reads local pages and returns to the same view, phone=$phone',
      (t) async {
        await run(
          t,
          size: phone ? const Size(390, 844) : const Size(1200, 760),
        );
        final queries = <Map<String, String>>[];
        hub.handle = (request) {
          if (request.endpoint != Endpoint.usage) return null;
          expect(request.isRead, isTrue);
          queries.add(request.query);
          final initial = !request.query.containsKey('cursor');
          return {
            'days': [
              {
                'day': request.query['start'],
                'agent': 'codex',
                'tokens': initial ? 12 : 2345,
              },
            ],
            if (initial) 'cursor': 'next',
          };
        };
        if (phone) {
          await t.tap(find.text('最近对话'));
          await t.pumpAndSettle();
        } else {
          await open(t);
          await t.enterText(input(), '保留这份草稿');
          await t.pumpAndSettle();
        }
        expect(queries, isEmpty);
        await t.tap(find.text('更多'));
        await t.pumpAndSettle();
        expect(find.text('2,345'), findsOneWidget);
        expect(queries.length, 2);
        expect(queries.last, {...queries.first, 'cursor': 'next'});
        await t.tap(find.byTooltip(phone ? '返回会话列表' : '返回对话'));
        await t.pumpAndSettle();
        if (phone) {
          expect(find.text('新对话'), findsNothing);
          expect(find.text('最近对话'), findsOneWidget);
        } else {
          expect(t.widget<EditableText>(input()).controller.text, '保留这份草稿');
        }
        await end(t);
      },
    );
  }

  Future<void> chord(WidgetTester t, LogicalKeyboardKey key) async {
    await t.sendKeyDownEvent(LogicalKeyboardKey.controlLeft);
    await t.sendKeyEvent(key);
    await t.sendKeyUpEvent(LogicalKeyboardKey.controlLeft);
    await t.pumpAndSettle();
  }

  testWidgets('draft ticks leave the header and the focused input mounted', (
    t,
  ) async {
    await run(t);
    await open(t);
    await t.enterText(input(), '没发完的草稿');
    await t.pumpAndSettle();
    final edit = t.widget<EditableText>(input());
    final s = runtime.sessions;
    Future<void> tick(int n, {Json changes = const {}}) async {
      hub.snapshots['binding-a'] = {
        ...s.current!.value,
        'generation': s.current!.generation + 1,
        'running': true,
        'live': {'epoch': 'epoch', 'after': '$n'},
        'drafts': [
          {'kind': 'text', 'block_id': 'a', 'text': '实时正文$n'},
        ],
        ...changes,
      };
      await s.sync();
      await t.pump(const Duration(milliseconds: 16));
    }

    await tick(1);
    final header = t.widget<SessionHeader>(find.byType(SessionHeader));
    final composer = t.widget<ConversationComposer>(
      find.byType(ConversationComposer),
    );
    final prior = t.widget<ConversationTimeline>(
      find.byType(ConversationTimeline),
    );
    for (var i = 2; i <= 32; i++) {
      await tick(i);
      expect(t.widget<SessionHeader>(find.byType(SessionHeader)), same(header));
      expect(
        t.widget<ConversationComposer>(find.byType(ConversationComposer)),
        same(composer),
      );
      expect(
        t
            .widget<ConversationTimeline>(find.byType(ConversationTimeline))
            .data
            .live
            .whereType<TimelineMessage>()
            .last
            .text,
        '实时正文$i',
      );
    }
    expect(
      t
          .widget<ConversationTimeline>(find.byType(ConversationTimeline))
          .data
          .history,
      same(prior.data.history),
    );
    expect(edit.controller.text, '没发完的草稿');
    expect(edit.focusNode.hasFocus, isTrue);
    await tick(33, changes: {'title': '变更后的标题'});
    expect(t.widget<SessionHeader>(find.byType(SessionHeader)).title, '变更后的标题');
    await tick(34, changes: {'running': false, 'drafts': []});
    expect(
      t
          .widget<ConversationTimeline>(find.byType(ConversationTimeline))
          .data
          .live
          .whereType<TimelineMessage>(),
      isEmpty,
    );
    await end(t);
  });

  testWidgets(
    'first open lays out the heading and input footprint without a binding',
    (t) async {
      await run(t);
      final pending = Completer<Json>();
      hub.handle = (r) => r.key == 'binding-a' ? pending.future : null;
      await t.tap(find.text('在工作区中恢复草稿').first);
      await t.pump();
      await t.pump(const Duration(milliseconds: 320));
      expect(find.byType(OpeningSession), findsOneWidget);
      expect(
        find.descendant(
          of: find.byType(OpeningSession),
          matching: find.text('在工作区中恢复草稿'),
        ),
        findsOneWidget,
      );
      expect(find.byType(PendingComposer), findsOneWidget);
      expect(find.byType(ConversationTimeline), findsNothing);
      expect(find.byType(ConversationComposer), findsNothing);
      expect(find.byTooltip('发送').hitTestable(), findsNothing);
      expect(runtime.sessions.editor, isNull);
      final box = t.getRect(find.byKey(const ValueKey('pending-composer')));
      pending.complete({'session': hub.snapshots['binding-a']});
      await t.pumpAndSettle();
      final ready = t.getRect(find.byKey(const ValueKey('composer-box')));
      expect(find.byType(OpeningSession), findsNothing);
      expect(ready.left, closeTo(box.left, 1));
      expect(ready.right, closeTo(box.right, 1));
      expect(ready.bottom, closeTo(box.bottom, 1));
      expect(ready.top, closeTo(box.top, 2));
      expect(hub.count('submit'), 0);
      await end(t);
    },
  );

  for (final (locked, readOnly) in [
    (false, true),
    (true, true),
    (true, false),
  ]) {
    testWidgets(
      'narrow opening, external lock = $locked, read only = $readOnly',
      (t) async {
        await run(
          t,
          size: const Size(390, 844),
          continuous: locked,
          prepare: (hub) {
            final row = hub.rows.first;
            row['mode'] = readOnly ? 'read' : 'continue';
            if (locked) row['occupancy'] = 'external_locked';
            hub.snapshots['binding-a']!.addAll({
              ...row,
              if (readOnly) 'queueStatus': 'unknown',
            });
          },
        );
        final pending = Completer<Json>();
        hub.handle = (r) => r.key == 'binding-a' ? pending.future : null;
        await t.tap(find.text('在工作区中恢复草稿').first);
        await t.pump();
        await t.pump(const Duration(milliseconds: 480));
        await t.pump();
        final label = locked ? '外部占用 · 只读' : '只读会话';
        expect(find.byType(OpeningSession), findsOneWidget);
        expect(find.text(readOnly ? label : '外部占用'), findsOneWidget);
        expect(
          find.byKey(const ValueKey('pending-composer')),
          readOnly ? findsNothing : findsOneWidget,
        );
        expect(input(), findsNothing);
        pending.complete({'session': hub.snapshots['binding-a']});
        await t.pump();
        await t.pump(const Duration(milliseconds: 480));
        await t.pump();
        expect(find.byType(OpeningSession), findsNothing);
        if (readOnly) {
          expect(find.text(label), findsOneWidget);
          expect(find.textContaining('排队消息暂不可用'), findsNothing);
          expect(input(), findsNothing);
        } else {
          expect(find.text('这段对话正在外部应用里进行'), findsOneWidget);
          expect(input(), findsOneWidget, reason: 'may draft, may not send');
          expect(runtime.sessions.writable, isFalse);
        }
        expect(hub.count('submit'), 0);
        await end(t);
      },
    );
  }

  testWidgets(
    'back from a pending narrow pane keeps the list when the result arrives',
    (t) async {
      await run(t, size: const Size(390, 844));
      final pending = Completer<Json>();
      hub.handle = (r) => r.key == 'binding-a' ? pending.future : null;
      await t.tap(find.text('在工作区中恢复草稿').first);
      await t.pumpAndSettle();
      expect(find.byType(OpeningSession), findsOneWidget);
      await t.tap(find.byTooltip('返回会话列表'));
      await t.pumpAndSettle();
      pending.complete({'session': hub.snapshots['binding-a']});
      await t.pumpAndSettle();
      expect(find.byType(CatalogSidebar), findsOneWidget);
      expect(find.byType(OpeningSession), findsNothing);
      expect(find.byType(ConversationTimeline), findsNothing);
      expect(runtime.sessions.current, isNull);
      expect(hub.count('submit'), 0);
      await end(t);
    },
  );

  testWidgets('session motion follows visible row order in either view', (
    t,
  ) async {
    await run(
      t,
      prepare: (hub) {
        // Put the second source row above the first in the rendered list.
        hub.rows.last['lastActivity'] = 1700000000000;
      },
    );
    await open(t);
    expect(
      t.getCenter(sidebarRow('独立的会话')).dy,
      lessThan(t.getCenter(sidebarRow('在工作区中恢复草稿')).dy),
    );
    final header = find.byType(SessionHeader);
    final timeline = find.byType(ConversationTimeline);
    final composer = find.byKey(const ValueKey('composer-box'));
    final heading = t.getRect(header);
    final editor = t.getRect(composer);
    final origin = t.getTopLeft(timeline);
    void expectFixedControls() {
      expect(t.getRect(header), heading);
      expect(t.getRect(composer), editor);
      for (final control in [header, composer]) {
        final ancestors = find.ancestor(
          of: control,
          matching: find.byType(Opacity),
        );
        expect(
          t.widgetList<Opacity>(ancestors).map((o) => o.opacity),
          everyElement(1.0),
        );
      }
    }

    Future<void> switchTo(String title, String key) async {
      final current = runtime.sessions.current!.value['title'] as String;
      final source = sidebarRow(current);
      final target = sidebarRow(title);
      final down = t.getCenter(source).dy < t.getCenter(target).dy;
      await t.tap(target);
      await t.pump();
      await t.pump();
      expect(runtime.sessions.current?.key, key);
      expectFixedControls();
      expect(t.getTopLeft(timeline) - origin, Offset(0, down ? 10 : -10));
      await t.pump(const Duration(milliseconds: 50));
      expectFixedControls();
      expect(t.getTopLeft(timeline).dx, origin.dx);
      expect(
        (t.getTopLeft(timeline) - origin).distance,
        inExclusiveRange(0, 10),
      );
      await t.pumpAndSettle();
      expect(t.getTopLeft(timeline), origin);
    }

    await switchTo('独立的会话', 'binding-b');
    await switchTo('在工作区中恢复草稿', 'binding-a');
    await t.tap(find.text('最近对话'));
    await t.pumpAndSettle();
    await switchTo('独立的会话', 'binding-b');
    await runtime.preferences.update({
      'appearance': {'reduced': true},
    });
    await t.pumpAndSettle();
    await t.tap(sidebarRow('在工作区中恢复草稿'));
    await t.pump();
    await t.pump();
    expect(runtime.sessions.current?.key, 'binding-a');
    expectFixedControls();
    expect(t.getTopLeft(timeline), origin);
    await end(t);
  });

  testWidgets('a slow switch retires the outgoing surface after the hand-off', (
    t,
  ) async {
    var barBuilds = 0;
    await run(
      t,
      desktopBar: (_, __) {
        barBuilds++;
        return const SizedBox(height: 36);
      },
    );
    await open(t);
    final before = barBuilds;
    final header = find.byType(SessionHeader);
    final heading = t.getRect(header);
    final origin = t.getTopLeft(find.byType(ConversationTimeline));
    final down =
        t.getCenter(sidebarRow('独立的会话')).dy >
        t.getCenter(sidebarRow('在工作区中恢复草稿')).dy;
    final timeline = t.element(find.byType(ConversationTimeline));
    final edit = t.widget<EditableText>(input());
    await t.enterText(input(), '来自 A');
    await t.pumpAndSettle();
    final composer = find.byKey(const ValueKey('composer-box'));
    final editor = t.getRect(composer);
    final delayed = Completer<Json>();
    hub.handle = (r) => r.key == 'binding-b' ? delayed.future : null;
    await t.tap(find.text('独立的会话').first);
    await t.pump();
    expect(runtime.sessions.current, isNull);
    expect(runtime.sessions.editor, isNull);
    expect(runtime.sessions.writable, isFalse);
    expect(find.text('正在打开会话…'), findsNothing);
    expect(t.element(find.byType(ConversationTimeline)), same(timeline));
    expect(
      t.widget<SessionHeader>(find.byType(SessionHeader)).title,
      '在工作区中恢复草稿',
    );
    expect(edit.focusNode.canRequestFocus, isFalse);
    expect(find.byTooltip('发送').hitTestable(), findsNothing);
    expect(barBuilds, before);
    await t.pump(const Duration(milliseconds: 60));
    expect(t.getRect(header), heading);
    expect(t.getRect(composer), editor);
    final departing = t.getTopLeft(find.byType(ConversationTimeline)) - origin;
    expect(departing.dx, 0);
    expect(departing.dy, down ? lessThan(0) : greaterThan(0));
    await t.pump(const Duration(milliseconds: 140));
    expect(find.text('正在切换会话…'), findsOneWidget);
    expect(find.byType(ConversationTimeline), findsNothing);
    expect(find.byType(PendingComposer), findsOneWidget);
    expect(find.text('来自 A'), findsNothing);
    expect(
      find.descendant(
        of: find.byType(OpeningSession),
        matching: find.text('独立的会话'),
      ),
      findsOneWidget,
    );
    delayed.complete({'session': hub.snapshots['binding-b']});
    await t.pumpAndSettle();
    expect(runtime.sessions.current?.key, 'binding-b');
    expect(t.widget<SessionHeader>(find.byType(SessionHeader)).title, '独立的会话');
    expect(t.element(find.byType(ConversationTimeline)), isNot(same(timeline)));
    expect(t.widget<EditableText>(input()).controller.text, isEmpty);
    expect(find.text('正在切换会话…'), findsNothing);
    expect(barBuilds, before);
    await end(t);
  });

  testWidgets(
    'a grant loss removes the old surface before a delayed read returns',
    (t) async {
      await run(t);
      await open(t);
      await t.enterText(input(), '撤销后的草稿');
      final delayed = Completer<Json>();
      hub.handle = (r) => r.key == 'binding-b' ? delayed.future : null;
      await t.tap(find.text('独立的会话').first);
      await t.pump();
      expect(find.byType(SessionHeader), findsOneWidget);
      object(object(hub.status['agents'])['pi'])['connected'] = false;
      hub.emit('status.changed', hub.status);
      await t.pump();
      await t.pump();
      expect(find.byType(SessionHeader), findsNothing);
      expect(find.byType(ConversationComposer), findsNothing);
      delayed.complete({'session': hub.snapshots['binding-b']});
      await t.pumpAndSettle();
      expect(runtime.sessions.current, isNull);
      expect(find.text('撤销后的草稿'), findsNothing);
      expect(hub.count('submit'), 0);
      await end(t);
    },
  );

  for (final useSearch in [false, true]) {
    testWidgets('a slow selection can be superseded, search = $useSearch', (
      t,
    ) async {
      await run(t);
      await open(t);
      await t.enterText(input(), '来自 A');
      final delayed = Completer<Json>();
      hub.handle = (r) => r.key == 'binding-b' ? delayed.future : null;
      await t.tap(find.text('独立的会话').first);
      await t.pumpAndSettle();
      expect(runtime.sessions.selecting, isTrue);
      if (useSearch) {
        await chord(t, LogicalKeyboardKey.keyK);
        final focused = find.byWidgetPredicate(
          (w) => w is EditableText && w.focusNode.hasFocus,
        );
        expect(focused, findsOneWidget);
        expect(input(), findsNothing);
        expect(find.byType(PendingComposer), findsOneWidget);
        expect(hub.count('submit'), 0);
        await t.enterText(focused, '在工作区中恢复草稿');
        await t.pumpAndSettle();
        await t.sendKeyEvent(LogicalKeyboardKey.enter);
      } else {
        final row = find.descendant(
          of: find.byType(CatalogSidebar),
          matching: find.text('在工作区中恢复草稿'),
        );
        await t.tap(row.hitTestable());
      }
      await t.pumpAndSettle();
      expect(runtime.sessions.current?.key, 'binding-a');
      delayed.complete({'session': hub.snapshots['binding-b']});
      await t.pumpAndSettle();
      expect(runtime.sessions.subscriptions.owns('binding-a'), isTrue);
      expect(t.widget<EditableText>(input()).controller.text, '来自 A');
      await end(t);
    });
  }

  testWidgets(
    'sidebar button and keyboard can alternate without taking focus from a draft',
    (t) async {
      await run(t);
      await open(t);
      await t.tap(find.byTooltip('收起侧栏'));
      await t.pumpAndSettle();
      expect(find.byType(CatalogSidebar), findsNothing);
      String? currentToggle() => FocusManager.instance.primaryFocus?.context
          ?.findAncestorWidgetOfExactType<Tooltip>()
          ?.message;
      expect(currentToggle(), '展开侧栏');
      await chord(t, LogicalKeyboardKey.keyB);
      expect(find.byType(CatalogSidebar), findsOneWidget);
      expect(currentToggle(), '收起侧栏');
      await t.tap(find.byTooltip('收起侧栏'));
      await t.pumpAndSettle();
      await t.tap(find.byTooltip('展开侧栏'));
      await t.pumpAndSettle();
      expect(currentToggle(), '收起侧栏');
      await t.enterText(input(), '切换前');
      final draft = t.widget<EditableText>(input());
      await chord(t, LogicalKeyboardKey.keyB);
      expect(find.byType(CatalogSidebar), findsNothing);
      expect(draft.focusNode.hasPrimaryFocus, isTrue);
      expect(t.widget<EditableText>(input()).controller.text, '切换前');
      await end(t);
    },
  );

  testWidgets(
    'selecting and changing the list view keep app preferences quiet',
    (t) async {
      await run(t);
      var changes = 0;
      runtime.preferences.addListener(() => changes++);
      await open(t);
      await t.tap(find.text('独立的会话').first);
      await t.pumpAndSettle();
      expect(runtime.sessions.current?.key, 'binding-b');
      expect(
        changes,
        0,
        reason: 'selection must not invalidate the global theme',
      );
      expect(store.data.containsKey('preferences-v1'), isFalse);
      final catalog = runtime.catalog.value;
      await t.tap(find.text('最近对话').first);
      await t.pumpAndSettle();
      expect(changes, 0);
      expect(runtime.catalog.value, same(catalog));
      expect(
        (await runtime.records.read('layout-v1'))['sidebar']['view'],
        'recent',
      );
      await t.tap(find.byTooltip('收起侧栏'));
      await t.pumpAndSettle();
      final saved = await runtime.records.read('layout-v1');
      expect(saved['collapsed'], isTrue);
      expect(saved['sidebar']['view'], 'recent');
      expect(changes, 0);
      await end(t);
      await run(t, prior: store);
      expect(find.byType(CatalogSidebar), findsNothing);
      await chord(t, LogicalKeyboardKey.keyB);
      expect(find.byType(CatalogSidebar), findsOneWidget);
      bool selected(String name) => t
          .widget<RwAction>(
            find
                .ancestor(of: find.text(name), matching: find.byType(RwAction))
                .first,
          )
          .selected;
      expect(selected('最近对话'), isTrue);
      await t.tap(find.text('项目').first);
      await t.pumpAndSettle();
      expect(selected('项目'), isTrue);
      await end(t);
    },
  );

  testWidgets('navigate, type, switch and send through the R3 fixture', (
    t,
  ) async {
    await run(t);
    expect(find.byType(CatalogSidebar), findsOneWidget);
    expect(find.byKey(const ValueKey('new-message')), findsOneWidget);
    await open(t);
    await t.enterText(input(), '把多行\n内容留在这里');
    await t.pump();
    await t.tap(find.text('独立的会话').first);
    await t.pumpAndSettle();
    expect(runtime.sessions.editor!.text, isEmpty);
    await t.enterText(input(), '第二个会话');
    await t.pump();
    await open(t);
    expect(t.widget<EditableText>(input()).controller.text, '把多行\n内容留在这里');
    await t.tap(input());
    await t.sendKeyEvent(LogicalKeyboardKey.enter);
    await t.pumpAndSettle();
    expect(hub.count('submit'), 1);
    expect(
      hub.requests.singleWhere((r) => r.action == 'submit').body['text'],
      '把多行\n内容留在这里',
    );
    expect(runtime.sessions.editor!.text, isEmpty);
    expect(find.text('已受理，等待回显'), findsOneWidget);
    final id = hub.requests
        .singleWhere((r) => r.action == 'submit')
        .body['requestId'];
    final snapshot = hub.snapshots['binding-a']!;
    hub.snapshots['binding-a'] = {
      ...snapshot,
      'generation': integer(snapshot['generation']) + 1,
      'rows': [
        ...objects(snapshot['rows']),
        {
          'kind': 'user',
          'clientMessageId': id,
          'cursor': '66',
          'text': '把多行\n内容留在这里',
        },
      ],
    };
    hub.emit('changed', {'binding_id': 'binding-a'});
    await t.pumpAndSettle();
    expect(find.text('已受理，等待回显'), findsNothing);
    expect(hub.count('submit'), 1);
    await end(t);
  });

  testWidgets(
    'first message chooses a granted folder only after the operator confirms',
    (t) async {
      var status = 'cancel';
      late Json original;
      await run(
        t,
        prepare: (h) {
          original = objects(h.catalog['workspaces']).single;
          h.catalog['workspaces'] = <Json>[];
          h.catalog['sessions'] = <Json>[];
          h.status['connections'] = {'directories': <Json>[]};
          h.handle = (r) {
            if (r.endpoint == Endpoint.pickWorkspace) {
              expect(r.key, 'pi');
              if (status == 'cancel') throw const ClientFailure('cancelled');
              if (status == 'missing') return {'workspaceId': 'other'};
              h.status['connections'] = {
                'directories': [
                  {'id': 'workspace-a', 'path': '/work'},
                ],
              };
              h.catalog['workspaces'] = [original];
              return {'workspaceId': 'workspace-a'};
            }
            if (r.endpoint == Endpoint.create) {
              expect(r.body['workspaceId'], 'workspace-a');
              return {'session': h.snapshots['binding-a']};
            }
            return null;
          };
        },
      );
      final field = find.byKey(const ValueKey('new-message'));
      expect(field, findsOneWidget);
      await t.enterText(field, '先确认目录，再处理');
      for (final action in ['cancel', 'missing', 'accept']) {
        status = action;
        await t.tap(field);
        await t.sendKeyEvent(LogicalKeyboardKey.enter);
        await t.pumpAndSettle();
        if (action != 'accept') {
          expect(
            hub.requests.where((r) => r.endpoint == Endpoint.create),
            isEmpty,
          );
          expect(hub.count('submit'), 0);
          expect(find.text('先确认目录，再处理'), findsOneWidget);
        }
      }
      expect(
        hub.requests.where((r) => r.endpoint == Endpoint.pickWorkspace),
        hasLength(3),
      );
      expect(
        hub.requests.where((r) => r.endpoint == Endpoint.create),
        hasLength(1),
      );
      expect(
        hub.requests.singleWhere((r) => r.action == 'submit').body['text'],
        '先确认目录，再处理',
      );
      await end(t);
    },
  );
  testWidgets(
    'layout changes, theme, text size and navigation retain the same local draft',
    (t) async {
      await run(t);
      await open(t);
      await t.enterText(input(), '保留会话草稿');
      await t.pump();
      await runtime.preferences.update({
        'mode': 'dark',
        'appearance': {'size': 20},
      });
      for (final width in [1000, 810, 800, 781, 780, 390, 1200]) {
        t.view.physicalSize = Size(width.toDouble(), 844);
        await t.pumpAndSettle();
        expect(
          find.byType(CatalogSidebar),
          width > 780 ? findsOneWidget : findsNothing,
        );
        expect(t.widget<EditableText>(input()).controller.text, '保留会话草稿');
        expect(t.takeException(), isNull);
      }
      await chord(t, LogicalKeyboardKey.comma);
      expect(find.byType(WorkbenchSettings), findsOneWidget);
      await chord(t, LogicalKeyboardKey.arrowLeft);
      await runtime.preferences.update({'zoom': 1.5});
      await t.pumpAndSettle();
      expect(find.byType(WorkbenchSettings), findsOneWidget);
      expect(runtime.sessions.editor!.text, '保留会话草稿');
      expect(hub.count('submit'), 0);
      await end(t);
    },
  );
  testWidgets('narrow single-pane navigation, find and in-place revocation', (
    t,
  ) async {
    await run(t, size: const Size(390, 844));
    expect(find.byType(CatalogSidebar), findsOneWidget);
    expect(find.byKey(const ValueKey('new-message')), findsNothing);
    await open(t);
    await t.enterText(input(), '撤权后不展示');
    await t.pump();
    await chord(t, LogicalKeyboardKey.keyK);
    expect(find.byType(EditableText), findsAtLeastNWidgets(2));
    await t.sendKeyEvent(LogicalKeyboardKey.escape);
    await t.pumpAndSettle();
    object(object(hub.status['agents'])['pi'])['connected'] = false;
    hub.emit('status.changed', hub.status);
    await t.pumpAndSettle();
    expect(find.byType(ConversationComposer), findsNothing);
    expect(find.text('撤权后不展示'), findsNothing);
    expect(hub.count('submit'), 0);
    await end(t);
  });
  testWidgets(
    'IME confirmation and Shift-Enter never dispatch a partial turn',
    (t) async {
      await run(t);
      await open(t);
      await t.showKeyboard(input());
      t.testTextInput.updateEditingValue(
        const TextEditingValue(
          text: 'zhong',
          composing: TextRange(start: 0, end: 5),
          selection: TextSelection.collapsed(offset: 5),
        ),
      );
      await t.pump();
      await t.sendKeyEvent(LogicalKeyboardKey.enter);
      await t.pump();
      expect(hub.count('submit'), 0);
      await t.enterText(input(), '中文');
      await t.sendKeyDownEvent(LogicalKeyboardKey.shiftLeft);
      await t.sendKeyEvent(LogicalKeyboardKey.enter);
      await t.sendKeyUpEvent(LogicalKeyboardKey.shiftLeft);
      await t.pump();
      expect(hub.count('submit'), 0);
      await end(t);
    },
  );
}
