import 'package:flutter/gestures.dart' show PointerDeviceKind;
import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/catalog/catalog.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/design/overlay.dart' show RwOverlaySurface;

import 'fixtures.dart';

class Harness {
  CatalogData data = CatalogData.fromJson(status, catalog());
  String? selected = 'route';
  final events = <(String, Json)>[];
  final created = <(String, String)>[];
  final selections = <Json>[];
  Json preferences = {};

  Future<void> show(
    WidgetTester tester, {
    bool desktop = false,
    bool compact = false,
    bool dark = false,
    bool contrast = false,
    bool motion = false,
    double scale = 1,
    double width = 268,
    double height = 760,
    List<CatalogShortcut> shortcuts = const [],
    bool moreSelected = false,
  }) async {
    final size = compact
        ? Size(390, height == 760 ? 844 : height)
        : Size(1200, height);
    await tester.binding.setSurfaceSize(size);
    addTearDown(() => tester.binding.setSurfaceSize(null));
    await tester.pumpWidget(
      MaterialApp(
        home: MediaQuery(
          data: MediaQueryData(
            size: size,
            textScaler: TextScaler.linear(scale),
            disableAnimations: !motion,
          ),
          child: RwTheme(
            tokens: RwTokens(
              dark: dark,
              reducedMotion: !motion,
              highContrast: contrast,
            ),
            child: Align(
              alignment: Alignment.centerLeft,
              child: SizedBox(
                width: compact ? 390 : width,
                child: CatalogSidebar(
                  data: data,
                  selectedKey: selected,
                  onSelect: selections.add,
                  onCreate: (host, id) => created.add((host, id)),
                  onAction: (action, payload) => events.add((action, payload)),
                  desktop: desktop,
                  shortcuts: shortcuts,
                  moreSelected: moreSelected,
                  initialPreferences: preferences,
                ),
              ),
            ),
          ),
        ),
      ),
    );
    if (motion && find.byType(RwRunningRing).evaluate().isNotEmpty) {
      await tester.pump();
    } else {
      await tester.pumpAndSettle();
    }
  }
}

Future<void> press(WidgetTester tester, Finder finder) async {
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

Rect moreRect(WidgetTester tester) => tester.getRect(
  find.ancestor(of: find.text('更多'), matching: find.byType(RwAction)),
);

void main() {
  testWidgets('project shortcuts share the session scroll or stay fixed', (
    t,
  ) async {
    final h = Harness()..selected = null;
    h.data = CatalogData.fromJson(
      status,
      catalog(rows: List.generate(90, (i) => session('row-$i'))),
    );
    final taps = <String>[];
    await h.show(
      t,
      shortcuts: [
        for (final placement in CatalogPlacement.values)
          CatalogShortcut(
            placement: placement,
            label: placement.name,
            icon: LucideIcons.layoutGrid,
            onPressed: () => taps.add(placement.name),
          ),
      ],
    );
    final pinned = [find.text('新对话'), find.text('fixed')];
    final initial = pinned.map(t.getRect).toList();
    expect(t.getCenter(find.text('更多')).dy, greaterThan(initial.last.bottom));
    await press(t, find.text('更多'));
    expect(h.events.last.$1, 'more');
    await press(t, find.text('scrolling'));
    final scroll = t
        .widget<CustomScrollView>(find.byType(CustomScrollView))
        .controller!;
    scroll.jumpTo(900);
    await t.pumpAndSettle();
    expect(pinned.map(t.getRect), initial);
    expect(find.text('更多').hitTestable(), findsNothing);
    expect(find.byTooltip('添加工作区').hitTestable(), findsNothing);
    expect(find.text('工作区管理').hitTestable(), findsNothing);
    expect(find.text('scrolling').hitTestable(), findsNothing);
    await press(t, find.text('fixed'));
    expect(taps, ['scrolling', 'fixed']);
    await press(t, find.text('最近对话'));
    expect(find.text('新对话'), findsNothing);
    expect(find.text('fixed'), findsNothing);
    expect(find.text('scrolling'), findsNothing);
    expect(find.byTooltip('添加工作区'), findsNothing);
    expect(find.text('工作区管理'), findsNothing);
    expect(find.byTooltip('筛选与分组'), findsNothing);
    await press(t, find.text('更多'));
    expect(h.events.last.$1, 'more');
    await press(t, find.text('项目'));
    expect(scroll.offset, closeTo(900, .5));
  });

  testWidgets(
    'portrait keeps tabs and settings fixed while More scrolls with the list',
    (t) async {
      final h = Harness()..preferences = {'view': 'recent'};
      h.data = CatalogData.fromJson(
        status,
        catalog(rows: List.generate(90, (i) => session('row-$i'))),
      );
      await h.show(t, compact: true, moreSelected: true);
      final more = find.text('更多');
      final search = find.byTooltip('搜索会话 (Ctrl / ⌘ K)');
      final targets = [
        find.text('项目'),
        find.text('最近对话'),
        search,
        find.text('设置'),
      ];
      final centers = targets.map(t.getCenter).toList();
      for (final center in centers.take(3)) {
        expect(center.dy, closeTo(t.getCenter(search).dy, 1));
      }
      expect(centers[0].dx + centers[1].dx, closeTo(390, 1));
      expect(centers[2].dx, greaterThan(centers[1].dx));
      expect(t.getCenter(more).dy, greaterThan(t.getCenter(search).dy));
      expect(
        t.getTopLeft(find.byType(CustomScrollView)).dy,
        lessThanOrEqualTo(56),
      );
      expect(
        t
            .widget<RwAction>(
              find.ancestor(of: more, matching: find.byType(RwAction)),
            )
            .selected,
        isTrue,
      );
      await press(t, more);
      expect(h.events.last.$1, 'more');
      await press(t, find.text('项目'));
      expect(find.text('新对话'), findsOneWidget);
      expect(targets.map(t.getCenter), centers);
      final create = t.getRect(find.text('新对话'));
      expect(t.getCenter(more).dy, greaterThan(create.bottom));
      await t.drag(find.byType(CustomScrollView), const Offset(0, -360));
      await t.pumpAndSettle();
      expect(more.hitTestable(), findsNothing);
      expect(find.text('工作区管理').hitTestable(), findsNothing);
      expect(t.getRect(find.text('新对话')), create);
      expect(targets.map(t.getCenter), centers);
    },
  );

  testWidgets('connection messages keep the settings controls fixed', (
    t,
  ) async {
    final h = Harness();
    final settings = find.ancestor(
      of: find.text('设置'),
      matching: find.byType(RwAction),
    );
    for (final width in [268.0, 224.0, 390.0]) {
      final compact = width == 390;
      final quick = find.byTooltip('快捷设置');
      Future<void> show() => h.show(
        t,
        width: width,
        compact: width == 390,
        scale: width == 224 ? 1.25 : 1,
      );
      h.data = CatalogData.fromJson(status, catalog());
      await show();
      final target = t.getRect(settings);
      final shortcut = compact ? null : t.getRect(quick);
      if (compact) {
        expect(find.byTooltip('快捷设置'), findsNothing);
        expect(target.center.dx, 195);
      }
      for (final (gateway, connected, message) in [
        ('ready', false, '正在重连'),
        ('starting', true, '正在连接'),
        ('error', true, '服务异常'),
      ]) {
        h.data = CatalogData.fromJson(
          {
            ...status,
            'gateway': {'state': gateway},
          },
          catalog(),
          connected: connected,
        );
        await show();
        if (!compact) expect(t.getRect(quick), shortcut);
        expect(t.getRect(settings), target);
        final label = t.getRect(find.text(message));
        expect(label.left, greaterThan(t.getRect(find.text('设置')).right));
        expect(label.right, lessThanOrEqualTo(target.right));
        await press(t, find.text(message));
        if (compact) {
          expect(
            find.descendant(
              of: find.byType(RwOverlaySurface),
              matching: find.text('连接与诊断'),
            ),
            findsOneWidget,
          );
          expect(find.text('深色'), findsOneWidget);
          await press(t, find.text('全部设置'));
        }
        expect(h.events.removeLast().$1, 'settings');
        expect(t.takeException(), isNull);
      }
    }
  });

  testWidgets('busy ring keeps turning until a confirmed terminal turn', (
    t,
  ) async {
    final h = Harness();
    Future<void> update(Json state) async {
      h.data = CatalogData.fromJson(
        status,
        catalog(
          rows: [
            {...session('active'), ...state},
          ],
        ),
      );
      await h.show(t, motion: true);
    }

    await update({'running': true, 'turnOutcome': 'completed'});
    final ring = find.byType(RwRunningRing);
    expect(ring, findsOneWidget);
    double rotation() => t
        .widget<RotationTransition>(
          find.descendant(of: ring, matching: find.byType(RotationTransition)),
        )
        .turns
        .value;
    final a = rotation();
    await t.pump(const Duration(milliseconds: 320));
    expect(rotation(), isNot(a));
    await t.pump(const Duration(milliseconds: 1440));
    expect(rotation(), inExclusiveRange(.3, .5));
    expect(find.byKey(const ValueKey(SessionSignal.completed)), findsNothing);
    await update({'running': true, 'pendingCount': 1});
    expect(ring, findsNothing);
    expect(find.byKey(const ValueKey(SessionSignal.attention)), findsOneWidget);
    for (final state in ['failed', 'completed']) {
      await update({'turnOutcome': state});
      expect(
        find.byKey(ValueKey(SessionSignal.values.byName(state))),
        findsOneWidget,
      );
    }
    await update({'turnOutcome': 'interrupted'});
    expect(find.byKey(const ValueKey(SessionSignal.completed)), findsOneWidget);
    expect(h.data.sessions.single.status, '已停止');
    await update({'turnOutcome': 'unknown'});
    expect(find.byKey(const ValueKey(SessionSignal.attention)), findsOneWidget);
    await update({});
    expect(find.byKey(const ValueKey(SessionSignal.completed)), findsNothing);
  });
  testWidgets(
    'the filter animates only its card and builds visible agents on demand',
    (t) async {
      final h = Harness();
      h.data = CatalogData.fromJson({
        ...status,
        'agents': {
          ...object(status['agents']),
          for (var i = 0; i < 200; i++)
            'agent-$i': {
              'hostRef': 'ref-$i',
              'label': '工作节点 $i',
              'connected': true,
            },
        },
      }, catalog(rows: [session('static')]));
      expect(h.data.agents.length, greaterThan(200));
      await h.show(t, compact: true, motion: true, height: 611);
      final list = t.element(find.byType(CustomScrollView));
      final trigger = find.byTooltip('筛选与分组');
      final card = find.byType(RwOverlaySurface);
      double alpha() => t.widget<RwOverlaySurface>(card).progress.value;
      await t.tap(trigger);
      await t.pump();
      await t.pump(const Duration(milliseconds: 40));
      expect(alpha(), inExclusiveRange(0, 1));
      expect(t.getSize(card).width, lessThanOrEqualTo(320));
      await t.pumpAndSettle();
      expect(
        find.descendant(of: card, matching: find.byType(AgentBadge)),
        findsNothing,
      );
      expect(find.text('刷新会话目录'), findsOneWidget);
      await press(t, find.text('会话状态'));
      expect(find.text('待处理'), findsOneWidget);
      expect(find.text('工作区分组'), findsNothing);
      await press(t, find.text('会话状态'));
      expect(find.text('待处理'), findsNothing);
      await press(t, find.text('Agent'));
      expect(
        find
            .descendant(of: card, matching: find.byType(AgentBadge))
            .evaluate()
            .length,
        inInclusiveRange(1, 40),
      );
      expect(find.text('刷新会话目录'), findsNothing);
      final options = find.descendant(
        of: card,
        matching: find.byType(Scrollable),
      );
      final position = t.state<ScrollableState>(options).position;
      expect(position.maxScrollExtent, greaterThan(2000));
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pump();
      await t.pump(const Duration(milliseconds: 45));
      expect(alpha(), inExclusiveRange(0, 1));
      await t.pumpAndSettle();
      expect(card, findsNothing);
      expect(t.element(find.byType(CustomScrollView)), same(list));
      expect(h.events, isEmpty);
    },
  );

  testWidgets('project tools stay aligned without moving the view switch', (
    t,
  ) async {
    final h = Harness();
    for (final width in [224.0, 264.0, 390.0, 480.0]) {
      await h.show(t, width: width, compact: width == 390);
      final shortcut = find.byTooltip('添加工作区');
      final filter = find.byTooltip('筛选与分组');
      expect(t.getCenter(shortcut).dy, closeTo(t.getCenter(filter).dy, 1));
      expect(
        t.getCenter(filter).dy,
        closeTo(t.getCenter(find.text('工作区管理')).dy, 1),
      );
      expect(t.getRect(shortcut).left, t.getRect(filter).right);
      expect(t.getRect(filter).top, greaterThan(moreRect(t).bottom));
      final targets = [find.text('项目'), find.text('最近对话')];
      final centers = targets.map(t.getCenter).toList();
      for (final icon in [LucideIcons.folder, LucideIcons.plus]) {
        expect(
          find.descendant(of: shortcut, matching: find.byIcon(icon)),
          findsOneWidget,
        );
      }
      expect(find.text('添加工作区'), findsNothing);
      await press(t, shortcut);
      expect(h.events.last.$1, 'newWorkspace');
      await press(t, find.text('最近对话'));
      expect(find.text('工作区管理'), findsNothing);
      expect(filter, findsNothing);
      expect(shortcut, findsNothing);
      expect(targets.map(t.getCenter), centers);
      await press(t, find.text('项目'));
      expect(t.takeException(), isNull);
    }
  });

  testWidgets(
    'large catalog fades in both directions with a single lazy list',
    (t) async {
      final h = Harness();
      h.data = CatalogData.fromJson(
        status,
        catalog(
          rows: List.generate(
            10000,
            (i) => session('s$i', title: '载荷 $i', time: 10000 - i),
          ),
          directories: [directory()],
        ),
      );
      await h.show(t, motion: true);
      final list = find.byType(CustomScrollView);
      final owner = t.element(list);
      final x = t.getTopLeft(list).dx;
      double alpha() => t
          .widget<Opacity>(
            find.ancestor(of: list, matching: find.byType(Opacity)).first,
          )
          .opacity;
      for (final toRecent in [true, false]) {
        await t.tap(find.text(toRecent ? '最近对话' : '项目'));
        await t.pump();
        await t.pump(const Duration(milliseconds: 55));
        final dx = t.getTopLeft(list).dx - x;
        expect(dx.abs(), inExclusiveRange(0, 13));
        expect(dx.isNegative, toRecent);
        expect(alpha(), inExclusiveRange(0, 1));
        await t.pump(const Duration(milliseconds: 45));
        await t.pump();
        await t.pump(const Duration(milliseconds: 50));
        expect((t.getTopLeft(list).dx - x).isNegative, !toRecent);
        expect(alpha(), inExclusiveRange(0, 1));
        await t.pumpAndSettle();
        expect(find.text('航线规划'), toRecent ? findsNothing : findsOneWidget);
        expect(
          find.byType(AgentBadge).evaluate().length,
          inInclusiveRange(1, 48),
        );
        expect(t.element(list), same(owner));
        expect(alpha(), 1);
      }
      await t.tap(find.text('最近对话'));
      await t.pump();
      await t.pump(const Duration(milliseconds: 35));
      await press(t, find.text('项目'));
      expect(find.text('航线规划'), findsOneWidget);
      expect(alpha(), 1);
    },
  );

  testWidgets(
    'a peer name follows its directory and leaves the count at the edge',
    (tester) async {
      const host = 'lan-0123456789abcdef-pi';
      const entry = {
        'host': host,
        'hostRef': 'station-pi',
        'deviceId': 'station',
        'agentId': 'pi',
        'workspaceId': 'charts',
        'shareId': 'approved',
      };
      final h = Harness();
      for (final width in [224.0, 264.0, 390.0, 480.0]) {
        for (final name in ['观测站', '观测站 · East Coast 海岸线测绘与航海定位专用工作站']) {
          h.data = CatalogData.fromJson(
            {
              'ready': true,
              'lan': {
                'local': {'id': 'local'},
                'peer': {
                  'id': 'station',
                  'name': name,
                  'role': 'controller',
                  'state': 'connected',
                  'workspaces': [
                    {'id': 'approved'},
                  ],
                },
              },
              'agents': {
                host: {
                  ...entry,
                  'label': 'Pi',
                  'connected': true,
                  'shares': [
                    {'workspaceId': 'charts', 'shareId': 'approved'},
                  ],
                },
              },
            },
            {
              'workspaces': [
                {...entry, 'label': '离线图层', 'canRead': true},
              ],
              'sessions': [
                for (final key in ['a', 'b'])
                  {
                    ...entry,
                    'title': '核对 $key',
                    'boundKey': key,
                    'sessionId': key,
                  },
              ],
            },
          );
          await h.show(
            tester,
            width: width,
            compact: width == 390,
            dark: width > 300,
            scale: width == 224 ? 1.25 : 1,
          );
          final title = tester.getRect(find.text('离线图层'));
          final device = tester.getRect(find.textContaining('· $name'));
          final count = tester.getRect(find.text('2'));
          expect(device.left - title.right, inInclusiveRange(3.0, 5.0));
          expect(device.right, lessThan(count.left));
          expect(count.right, closeTo(width - (width == 390 ? 17 : 18), .5));
          expect(device.width, lessThanOrEqualTo(width * .42));
          expect(find.byTooltip('离线图层 · $name'), findsOneWidget);
          expect(tester.takeException(), isNull);
        }
      }
    },
  );

  testWidgets('time, running dot and external lock share a trailing edge', (
    tester,
  ) async {
    final h = Harness();
    final now = DateTime.utc(2026, 12, 27, 10);
    h.data = CatalogData.fromJson(
      status,
      catalog(
        rows: [
          session(
            '计时',
            time: now.subtract(const Duration(hours: 8)).millisecondsSinceEpoch,
          ),
          session('运行', running: true),
          {...session('占用'), 'mode': 'read', 'occupancy': 'external_locked'},
        ],
        directories: [directory()],
      ),
      now: now,
    );
    for (final width in [264.0, 390.0, 480.0]) {
      await h.show(
        tester,
        width: width,
        compact: width == 390,
        dark: width > 300,
      );
      final edge = tester.getRect(find.text('8h')).right;
      expect(tester.getRect(find.text('外部运行中')).right, closeTo(edge, .1));
      final dot = find.byType(RwRunningRing).first;
      expect(tester.getRect(dot).right, closeTo(edge, .1));
      expect(
        tester.getCenter(dot).dy,
        closeTo(tester.getCenter(find.text('运行')).dy, .5),
      );
      expect(find.text('搜索'), findsNothing);
      final tool = find.byTooltip('搜索会话 (Ctrl / ⌘ K)');
      expect(tester.getSize(tool).width, inInclusiveRange(34.0, 48.0));
      expect(
        find.descendant(of: tool, matching: find.byIcon(LucideIcons.search)),
        findsOneWidget,
      );
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets('preferences loaded after mount restore view and grouping', (
    tester,
  ) async {
    final h = Harness();
    await h.show(tester);
    h.preferences = {'view': 'recent', 'grouping': 'workspace-agent'};
    await h.show(tester);
    expect(find.text('本机 / 航线规划'), findsNWidgets(3));
    await press(tester, find.text('项目'));
    expect(find.text('Codex'), findsOneWidget);
  });

  testWidgets('late saved preferences do not undo local interaction', (
    tester,
  ) async {
    final h = Harness();
    await h.show(tester);
    await press(tester, find.text('最近对话'));
    h.preferences = {'view': 'workspace', 'grouping': 'workspace-agent'};
    await h.show(tester);
    expect(find.text('本机 / 航线规划'), findsNWidgets(3));
    await press(tester, find.text('项目'));
    expect(find.text('Codex'), findsNothing);
  });
  testWidgets(
    'independent title-bar search, keyboard cancellation and refresh without selection',
    (tester) async {
      final h = Harness();
      await h.show(tester, desktop: true);
      final live = ValueNotifier(h.data);
      addTearDown(live.dispose);
      final result = showCatalogSearch(
        tester.element(find.byType(CatalogSidebar)),
        data: h.data,
        live: live,
        onSelect: h.selections.add,
        onAction: (a, p) => h.events.add((a, p)),
      );
      await tester.pumpAndSettle();
      await tester.enterText(find.byType(TextField), '新纪录');
      await tester.pumpAndSettle();
      expect(find.text('没有匹配的会话'), findsOneWidget);
      live.value = CatalogData.fromJson(
        status,
        catalog(rows: [session('new', title: '新纪录')]),
      );
      await tester.pumpAndSettle();
      expect(find.text('已加载的会话中匹配 1 个会话'), findsOneWidget);
      await press(tester, find.text('清空'));
      expect(
        tester.widget<TextField>(find.byType(TextField)).controller!.text,
        isEmpty,
      );
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pumpAndSettle();
      expect(find.byType(TextField), findsNothing);
      await result;
      expect(h.selections, isEmpty);
      expect(h.created, isEmpty);
    },
  );

  testWidgets(
    'keyboard tree navigation mounts distant rows and activates the focused binding',
    (tester) async {
      final h = Harness()..selected = null;
      h.data = CatalogData.fromJson(
        status,
        catalog(
          directories: [directory()],
          rows: List.generate(150, (i) => session('key-$i', title: '记录 $i')),
        ),
      );
      await h.show(tester);
      final action = tester.widget<RwAction>(
        find.ancestor(of: find.text('航线规划'), matching: find.byType(RwAction)),
      );
      action.focusNode!.requestFocus();
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowLeft);
      await tester.pumpAndSettle();
      expect(find.text('记录 0'), findsNothing);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowRight);
      await tester.pumpAndSettle();
      await tester.sendKeyEvent(LogicalKeyboardKey.end);
      await tester.pumpAndSettle();
      expect(find.text('记录 149').hitTestable(), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pumpAndSettle();
      expect(h.selections.single['boundKey'], 'key-149');
    },
  );

  testWidgets(
    'a short first page retains the requested position until the next page arrives',
    (tester) async {
      final h = Harness()..selected = null;
      h.preferences = {
        'positions': {'workspace': 62.5},
        'depth': 120,
      };
      final rows = List.generate(120, (i) => session('s$i', title: '项目 $i'));
      h.data = CatalogData.fromJson(
        status,
        catalog(rows: rows.take(25).toList(), more: true),
      );
      await h.show(tester);
      expect(find.text('加载更多 Pi 会话').hitTestable(), findsOneWidget);
      h.data = CatalogData.fromJson(status, catalog(rows: rows));
      await h.show(tester);
      expect(
        tester.getCenter(find.text('项目 61')).dy,
        closeTo(tester.getTopLeft(find.byType(CustomScrollView)).dy + 0, 1),
      );
      expect(
        tester.getCenter(find.text('项目 62')).dy,
        closeTo(tester.getTopLeft(find.byType(CustomScrollView)).dy + 36, 1),
      );
    },
  );

  testWidgets(
    'read-only external conversations, draft and unfinished task signals are distinct',
    (tester) async {
      final h = Harness();
      h.data = CatalogData.fromJson(
        status,
        catalog(
          rows: [
            {
              ...session('readonly'),
              'occupancy': 'external_locked',
              'mode': 'read',
            },
            session('task'),
            session('draft'),
          ],
        ),
        draftKeys: {'draft'},
        unfinishedKeys: {'task'},
        unreadKeys: {'task'},
      );
      await h.show(tester);
      expect(find.text('外部运行中'), findsOneWidget);
      expect(find.byIcon(LucideIcons.pencilLine), findsOneWidget);
      expect(
        find.byKey(const ValueKey(SessionSignal.attention)),
        findsOneWidget,
      );
      await press(tester, find.text('readonly'));
      expect(h.selections.single['mode'], 'read');
      await press(tester, find.text('航线规划'));
      expect(find.bySemanticsLabel(RegExp('待处理')), findsWidgets);
    },
  );
  testWidgets(
    'pagination forwards only the current opaque page and disables during refresh',
    (tester) async {
      final h = Harness();
      h.data = CatalogData.fromJson(status, catalog(more: true));
      await h.show(tester);
      await press(tester, find.text('加载更多 Pi 会话'));
      expect(h.events.single.$1, 'loadMore');
      expect(h.events.single.$2, {'host': 'pi', 'page': 'cursor/π+01'});
      h.data = CatalogData.fromJson(
        status,
        catalog(more: true),
        pageStates: {'pi': 'loading'},
      );
      await h.show(tester);
      await press(tester, find.text('正在加载 Pi 会话…'));
      expect(h.events, hasLength(1));
      h.data = CatalogData.fromJson(
        status,
        catalog(more: true),
        pageStates: {'pi': 'error'},
      );
      await h.show(tester);
      await press(tester, find.text('加载失败，重试 Pi'));
      expect(h.events, hasLength(2));
      h.data = CatalogData.fromJson(
        status,
        catalog(more: true),
        refreshing: true,
      );
      await h.show(tester);
      await press(tester, find.text('加载更多 Pi 会话'));
      expect(h.events, hasLength(2));
      h.data = CatalogData.fromJson(status, {
        ...catalog(),
        'hosts': {
          'pi': {'state': 'error'},
        },
      });
      await h.show(tester);
      await press(tester, find.text('重试加载 Pi 会话'));
      expect(h.events.last.$1, 'refresh');
    },
  );

  testWidgets(
    'open search receives appended pages, handles composition, clears on revocation',
    (tester) async {
      final h = Harness();
      h.data = CatalogData.fromJson(status, catalog(more: true));
      await h.show(tester);
      await press(tester, find.byTooltip('搜索会话 (Ctrl / ⌘ K)'));
      tester.testTextInput.updateEditingValue(
        const TextEditingValue(
          text: 'ling',
          composing: TextRange(start: 0, end: 4),
        ),
      );
      await tester.pump();
      expect(find.text('全部工作区 · 已加载 4 个会话'), findsOneWidget);
      await tester.testTextInput.receiveAction(TextInputAction.search);
      await tester.pumpAndSettle();
      expect(h.selections, isEmpty);
      expect(find.byType(TextField), findsOneWidget);
      await tester.enterText(find.byType(TextField), '另一页');
      await tester.pumpAndSettle();
      expect(find.text('没有匹配的会话'), findsOneWidget);
      await press(tester, find.text('加载更多 Pi 会话').last);
      expect(h.events.single.$1, 'loadMore');
      h.data = CatalogData.fromJson(
        status,
        catalog(rows: [session('another', title: '另一页新记录')]),
      );
      await h.show(tester);
      expect(find.text('已加载的会话中匹配 1 个会话'), findsOneWidget);
      h.data = CatalogData.fromJson({
        ...status,
        'agents': <String, dynamic>{},
      }, catalog());
      await h.show(tester);
      expect(find.text('另一页新记录'), findsNothing);
      expect(find.text('没有匹配的会话'), findsOneWidget);
      await tester.testTextInput.receiveAction(TextInputAction.search);
      await tester.pumpAndSettle();
      expect(h.selections, isEmpty);
    },
  );

  testWidgets(
    'independent creation dialog invalidates removed directory without redirecting writes',
    (tester) async {
      final h = Harness();
      await h.show(tester, desktop: true);
      final live = ValueNotifier(h.data);
      addTearDown(live.dispose);
      final opened = showCatalogCreate(
        tester.element(find.byType(CatalogSidebar)),
        data: h.data,
        onCreate: (host, id) => h.created.add((host, id)),
        onAction: (a, p) => h.events.add((a, p)),
        live: live,
      );
      await tester.pumpAndSettle();
      expect(find.text('Codex'), findsOneWidget);
      live.value = CatalogData.fromJson(
        status,
        catalog(
          rows: [],
          directories: [directory(id: 'other', path: '/new')],
        ),
      );
      await tester.pumpAndSettle();
      expect(find.text('请选择工作区'), findsOneWidget);
      expect(find.text('Codex'), findsNothing);
      await press(tester, find.text('请选择工作区'));
      await press(tester, find.text('添加工作区'));
      await opened;
      expect(h.created, isEmpty);
      expect(h.events.single.$1, 'addWorkspace');
    },
  );

  testWidgets(
    'large lists stay lazy and keep the same row across activity, tabs and selection',
    (tester) async {
      final h = Harness()..selected = null;
      final rows = List.generate(
        2000,
        (i) => session('s$i', title: '会话 $i', time: 3000 - i),
      );
      h.data = CatalogData.fromJson(status, catalog(rows: rows));
      await h.show(tester);
      expect(find.byType(AgentBadge).evaluate().length, lessThan(40));
      final controller = tester
          .widget<CustomScrollView>(find.byType(CustomScrollView))
          .controller!;
      final prefix =
          tester.getBottomLeft(find.byTooltip('筛选与分组')).dy -
          moreRect(tester).top;
      controller.jumpTo(prefix + 36 * 1101 + 4);
      await tester.pumpAndSettle();
      final before = tester.getTopLeft(find.text('会话 1100'));
      expect(
        tester.getCenter(find.text('会话 1100')).dy,
        closeTo(tester.getTopLeft(find.byType(CustomScrollView)).dy + 14, 1),
      );
      h.data = CatalogData.fromJson(
        status,
        catalog(rows: [session('urgent', pending: 2), ...rows]),
      );
      await h.show(tester);
      expect(
        (tester.getTopLeft(find.text('会话 1100')) - before).distance,
        lessThan(.01),
      );
      await press(tester, find.text('最近对话'));
      expect(find.text('会话 0'), findsOneWidget);
      await press(tester, find.text('项目'));
      expect(
        (tester.getTopLeft(find.text('会话 1100')) - before).distance,
        lessThan(.01),
      );
      h.selected = 's1850';
      await h.show(tester);
      expect(find.text('会话 1850').hitTestable(), findsOneWidget);
      expect(find.byType(AgentBadge).evaluate().length, lessThan(40));
    },
  );

  testWidgets(
    'load, first use, service error, empty, disconnected and recovered states',
    (tester) async {
      final h = Harness()..selected = null;
      h.data = CatalogData.fromJson(status, {}, loading: true);
      await h.show(tester, compact: true);
      expect(find.text('正在加载会话目录…'), findsOneWidget);
      h.data = CatalogData.fromJson({
        ...status,
        'agents': <String, dynamic>{},
      }, {});
      await h.show(tester, compact: true);
      await press(tester, find.text('连接 Agent'));
      expect(h.events.last.$1, 'connections');
      h.data = CatalogData.fromJson({
        'gateway': {'state': 'ready'},
        'agents': <String, dynamic>{},
      }, {});
      await h.show(tester, compact: true);
      expect(find.text('连接 Agent'), findsNothing);
      expect(find.text('暂无可用的 Agent。'), findsOneWidget);
      await press(tester, find.text('查看诊断'));
      expect(h.events.last.$1, 'diagnostics');
      await press(tester, find.byTooltip('刷新会话目录'));
      expect(h.events.last.$1, 'refresh');
      h.data = CatalogData.fromJson({
        ...status,
        'gateway': {'state': 'error'},
      }, {});
      await h.show(tester, compact: true);
      await press(tester, find.text('查看诊断'));
      expect(h.events.last.$1, 'diagnostics');
      h.data = CatalogData.fromJson(status, catalog(rows: [], directories: []));
      await h.show(tester, compact: true);
      expect(find.text('选择工作目录后，会话会显示在这里。'), findsOneWidget);
      await press(tester, find.text('新对话'));
      await press(tester, find.text('添加工作区'));
      expect(h.events.last.$1, 'addWorkspace');
      h.data = CatalogData.fromJson(status, catalog(), connected: false);
      await h.show(tester, compact: true);
      expect(find.text('正在重连'), findsOneWidget);
      await press(tester, find.text('阅读地图'));
      expect(h.selections, isEmpty);
      await press(tester, find.text('重试'));
      expect(h.events.last.$1, 'refresh');
      h.data = CatalogData.fromJson(status, catalog());
      await h.show(tester, compact: true);
      await press(tester, find.text('阅读地图'));
      expect(h.selections.single['boundKey'], 'maps');
    },
  );
  testWidgets(
    'Web dimensions, task priority, folding, selection and recent order',
    (tester) async {
      final h = Harness();
      await h.show(tester);
      expect(tester.getSize(find.byType(CatalogSidebar)), const Size(268, 760));
      final more = moreRect(tester);
      expect(more.top, tester.getTopLeft(find.byType(CustomScrollView)).dy);
      expect(more.height, 36);
      final start = tester.getRect(find.byTooltip('筛选与分组')).bottom;
      expect(start - more.bottom, 42);
      expect(tester.getCenter(find.text('航线规划')).dy, closeTo(start + 18, 1));
      expect(
        tester.getCenter(find.text('恢复上次阅读的位置')).dy,
        closeTo(start + 126, 1),
      );
      expect(tester.getTopLeft(find.text('恢复上次阅读的位置')).dx, 55);
      expect(tester.getSize(find.byType(AgentBadge).first).width, 16);
      await press(tester, find.text('航线规划'));
      expect(find.text('检查本地航线文件'), findsNothing);
      expect(find.bySemanticsLabel(RegExp('待处理')), findsWidgets);
      expect(h.events.last.$1, 'sidebarPreferences');
      expect(h.events.last.$2.toString(), isNot(contains('航线规划')));
      await press(tester, find.text('最近对话'));
      expect(tester.getSize(find.byType(AgentBadge).first).width, 34);
      expect(find.text('本机 / 航线规划'), findsNWidgets(3));
      expect(
        tester.getCenter(find.text('检查本地航线文件')).dy,
        greaterThan(tester.getCenter(find.text('恢复上次阅读的位置')).dy),
      );
      await press(tester, find.text('阅读地图'));
      expect(h.selections.single['boundKey'], 'maps');
      await press(tester, find.text('项目'));
      expect(find.text('检查本地航线文件'), findsNothing);
      h.selected = 'approval';
      await h.show(tester);
      expect(find.text('检查本地航线文件'), findsOneWidget);
    },
  );

  testWidgets('recent chats ignore and preserve hidden project filters', (
    t,
  ) async {
    final h = Harness();
    await h.show(t);
    await press(t, find.byTooltip('筛选与分组'));
    await press(t, find.text('会话状态'));
    await press(t, find.text('待处理'));
    expect(find.text('待处理 1'), findsOneWidget);
    expect(find.text('阅读地图'), findsNothing);
    await press(t, find.text('最近对话'));
    expect(find.text('工作区管理'), findsNothing);
    expect(find.byTooltip('筛选与分组'), findsNothing);
    expect(find.text('待处理 1'), findsNothing);
    expect(find.text('阅读地图'), findsOneWidget);
    await press(t, find.text('项目'));
    expect(find.text('待处理 1'), findsOneWidget);
    expect(find.text('阅读地图'), findsNothing);
  });

  testWidgets(
    'keyboard search ignores status filter and keeps it on selection',
    (tester) async {
      final h = Harness();
      await h.show(tester);
      expect(find.byTooltip('待处理 1'), findsNothing);
      await press(tester, find.byTooltip('筛选与分组'));
      expect(find.text('待处理'), findsNothing);
      await press(tester, find.text('会话状态'));
      await press(tester, find.text('待处理'));
      expect(find.text('恢复上次阅读的位置'), findsNothing);
      await press(tester, find.byTooltip('搜索会话 (Ctrl / ⌘ K)'));
      await tester.enterText(find.byType(TextField), '阅读');
      await tester.pumpAndSettle();
      expect(find.text('已加载的会话中匹配 2 个会话'), findsOneWidget);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.pump();
      await tester.testTextInput.receiveAction(TextInputAction.search);
      await tester.pumpAndSettle();
      expect(h.selections.single['boundKey'], 'maps');
      expect(find.byType(TextField), findsNothing);
      expect(find.text('待处理 1'), findsOneWidget);
      await press(tester, find.text('待处理 1'));
      expect(find.text('阅读地图'), findsOneWidget);
    },
  );

  testWidgets('menus dispatch host actions and do not mix workspace IDs', (
    tester,
  ) async {
    final h = Harness();
    await h.show(tester);
    await press(tester, find.text('新对话'));
    await press(tester, find.text('Codex'));
    expect(h.created, [('codex', 'routes')]);
    await press(tester, find.text('新对话'));
    await press(tester, find.text('航线规划').last);
    await tester.enterText(find.byType(TextField), '离线');
    await tester.pumpAndSettle();
    await press(tester, find.text('离线地图').last);
    await press(tester, find.text('Codex'));
    expect(h.created, hasLength(1));
    await press(tester, find.text('Pi'));
    expect(h.created.last, ('pi', 'maps'));
    await press(tester, find.byTooltip('筛选与分组'));
    await press(tester, find.text('工作区分组'));
    await press(tester, find.text('工作区 → Agent → 会话'));
    expect(h.events.last.$2['grouping'], 'workspace-agent');
    await press(tester, find.byTooltip('快捷设置'));
    await press(tester, find.text('深色'));
    expect(h.events.last.$1, 'theme');
    expect(h.events.last.$2, {'mode': 'dark'});
    await tester.longPress(find.text('阅读地图'));
    await tester.pumpAndSettle();
    await press(tester, find.text('文件收发箱'));
    expect(h.events.last.$1, 'files');
    expect(h.events.last.$2['boundKey'], 'maps');
    expect(h.selections, isEmpty);
  });

  testWidgets(
    'desktop and Web group project tools and disclose options on hover',
    (tester) async {
      final h = Harness();
      final logo = find.byType(RovewireMark);
      final name = find.text('Rovewire');
      final filter = find.byTooltip('筛选与分组');
      // Leave enough width for the synthetic test font.
      await h.show(tester, width: 320);
      final brandRect = tester.getRect(logo);
      final nameRect = tester.getRect(name);
      await h.show(tester, desktop: true, width: 320);
      expect(tester.getRect(logo), brandRect);
      expect(tester.getRect(name), nameRect);
      expect(
        tester.getCenter(filter).dy,
        closeTo(tester.getCenter(find.text('工作区管理')).dy, 1),
      );
      expect(
        tester.getTopLeft(find.text('新对话')).dy,
        greaterThan(brandRect.bottom),
      );
      for (final label in ['搜索会话 (Ctrl / ⌘ K)', '收起侧栏']) {
        expect(
          tester.getCenter(find.byTooltip(label)).dy,
          closeTo(brandRect.center.dy, .01),
        );
      }
      await press(tester, find.byTooltip('筛选与分组'));
      expect(find.text('全部 Agent'), findsNothing);
      final mouse = await tester.createGesture(kind: PointerDeviceKind.mouse);
      await mouse.addPointer();
      addTearDown(mouse.removePointer);
      await mouse.moveTo(tester.getCenter(find.text('会话状态')));
      await tester.pumpAndSettle();
      expect(find.text('待处理'), findsOneWidget);
      await mouse.moveTo(tester.getCenter(find.text('Agent')));
      await tester.pumpAndSettle();
      expect(find.text('待处理'), findsNothing);
      expect(
        tester.getRect(find.text('全部 Agent')).left,
        greaterThan(tester.getRect(find.text('Agent')).right),
      );
      await press(tester, find.text('Codex'));
      expect(find.text('检查本地航线文件'), findsNothing);
      expect(find.text('恢复上次阅读的位置'), findsOneWidget);
      await press(tester, find.text('Codex'));
      expect(find.text('检查本地航线文件'), findsOneWidget);
    },
  );

  testWidgets('brand stays above the desktop onboarding action', (
    tester,
  ) async {
    final h = Harness()..selected = null;
    h.data = CatalogData.fromJson({
      ...status,
      'agents': <String, dynamic>{},
    }, {});
    for (final dark in [false, true]) {
      await h.show(
        tester,
        desktop: true,
        dark: dark,
        width: 236,
        height: 400,
        scale: 1.3,
      );
      expect(find.text('Rovewire'), findsOneWidget);
      expect(
        tester.getBottomLeft(find.byType(RovewireMark)).dy,
        lessThan(tester.getTopLeft(find.text('连接 Agent')).dy),
      );
      expect(find.byTooltip('筛选与分组'), findsNothing);
      expect(tester.takeException(), isNull);
    }
  });

  testWidgets(
    '390px, enlarged text, theme switching, high contrast and unknown Agent',
    (tester) async {
      final h = Harness();
      await h.show(tester, compact: true, dark: true);
      final more = moreRect(tester);
      expect(more.top, tester.getTopLeft(find.byType(CustomScrollView)).dy);
      expect(more.height, 44);
      final start = tester.getRect(find.byTooltip('筛选与分组')).bottom;
      expect(start - more.bottom, 48);
      expect(tester.getCenter(find.text('航线规划')).dy, closeTo(start + 21.5, 1));
      expect(
        tester.getCenter(find.text('检查本地航线文件')).dy,
        closeTo(start + 64.5, 1),
      );
      expect(tester.getTopLeft(find.text('检查本地航线文件')).dx, 60);
      expect(find.byTooltip('收起侧栏'), findsNothing);
      h.data = CatalogData.fromJson(
        {
          ...status,
          'agents': {
            'pi': {'hostRef': 'ref-pi', 'label': '自定义安装 2', 'connected': true},
          },
        },
        catalog(
          rows: [
            session('long', title: '超长标题' * 60, pending: 16, running: true),
          ],
        ),
      );
      await h.show(tester, compact: true, contrast: true, scale: 1.5);
      expect(
        tester.widget<AgentBadge>(find.byType(AgentBadge)).label,
        '自定义安装 2',
      );
      await press(tester, find.text('最近对话'));
      await press(tester, find.byTooltip('搜索会话 (Ctrl / ⌘ K)'));
      await tester.enterText(find.byType(TextField), '自定义');
      await tester.pumpAndSettle();
      expect(find.text('已加载的会话中匹配 1 个会话'), findsOneWidget);
      await press(tester, find.byTooltip('关闭搜索'));
      expect(tester.takeException(), isNull);
    },
  );
}
