import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/local_agents.dart';
import 'package:rovewire_ui/rovewire_ui.dart';
import 'package:rovewire_ui/src/catalog/catalog.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/design/overlay.dart';
import 'package:rovewire_ui/src/settings/controls.dart';
import '../support/hub.dart';

void main() {
  late WorkbenchRuntime runtime;
  late WorkbenchCommands actions;

  Future<void> open(WidgetTester t) async {
    t.platformDispatcher.platformBrightnessTestValue = Brightness.light;
    addTearDown(t.platformDispatcher.clearPlatformBrightnessTestValue);
    runtime = WorkbenchRuntime(
      localAgents: localAgents,
      channel: Hub(),
      storage: MemoryStore(),
    );
    await t.pumpWidget(
      RovewireApp(
        runtime: runtime,
        desktopBar: (_, commands) {
          actions = commands;
          return AnchorMenu(
            label: '选择目录',
            choices: () => [choice('项目', () {})],
            child: const Text('目录'),
          );
        },
      ),
    );
    await t.pumpAndSettle();
  }

  Color? surface(WidgetTester t, Finder child) {
    final boxes = find.ancestor(of: child, matching: find.byType(DecoratedBox));
    final box = t.widget<DecoratedBox>(boxes.first);
    return (box.decoration as BoxDecoration).color;
  }

  testWidgets('only the shared caption and sidebar corner is rounded', (
    t,
  ) async {
    await open(t);
    final pane = find.byType(RwPaneSurface);
    ClipRRect clip() => t.widget<ClipRRect>(
      find.descendant(of: pane, matching: find.byType(ClipRRect)).first,
    );
    const corner = BorderRadius.only(topLeft: Radius.circular(RwTokens.small));
    expect(clip().borderRadius, corner);
    final element = t.element(pane);
    final edge = t.getTopLeft(pane);
    expect(edge.dx, t.getSize(find.byType(CatalogSidebar)).width);
    actions.toggleSidebar();
    await t.pumpAndSettle();
    expect(clip().clipBehavior, Clip.none);
    expect(t.getTopLeft(pane).dx, 0);
    expect(t.element(pane), same(element));
    actions.toggleSidebar();
    await t.pumpAndSettle();
    expect(t.getTopLeft(pane), edge);
    actions.settings();
    await t.pumpAndSettle();
    expect(clip().borderRadius, corner);
    expect(t.getTopLeft(pane).dy, edge.dy);
  });

  testWidgets(
    'restore a manual palette before the first frame without waiting for the host',
    (t) async {
      t.platformDispatcher.platformBrightnessTestValue = Brightness.light;
      addTearDown(t.platformDispatcher.clearPlatformBrightnessTestValue);
      final store = MemoryStore()
        ..data['preferences-v1'] =
            '{"mode":"dark","appearance":{"preset":"tide"}}';
      final hub = Hub();
      runtime = WorkbenchRuntime(
        localAgents: localAgents,
        channel: hub,
        storage: store,
      );
      await runtime.preferencesReady;
      expect(hub.requests, isEmpty);
      await t.pumpWidget(RovewireApp(runtime: runtime));
      final expected = RwTokens(
        dark: true,
        appearance: const {'preset': 'tide'},
      );
      expect(
        t.widget<Scaffold>(find.byType(Scaffold)).backgroundColor,
        expected.l0,
      );
      expect(t.element(find.byType(CatalogSidebar)).rw.l1, expected.l1);
      await t.pumpAndSettle();
      expect(runtime.directory.online, isTrue);
    },
  );

  testWidgets('sheet text and attachment switch with their background', (
    t,
  ) async {
    await open(t);
    final owner = t.element(find.byType(CatalogSidebar));
    final route = showSheet<void>(
      owner,
      title: 'note.txt',
      builder: (ctx) => SelectableText(
        'Attachment',
        style: TextStyle(fontFamily: ctx.rw.mono),
      ),
    );
    await t.pumpAndSettle();
    final title = find.text('note.txt');
    final editor = find.descendant(
      of: find.byType(SelectableText),
      matching: find.byType(EditableText),
    );
    final barrier = find.byType(AnimatedModalBarrier);
    final initial = t.widget<AnimatedModalBarrier>(barrier).color.value;
    t.platformDispatcher.platformBrightnessTestValue = Brightness.dark;
    await t.pump();
    final dark = RwTokens(dark: true);
    expect(DefaultTextStyle.of(t.element(title)).style.color, dark.text);
    expect(t.widget<EditableText>(editor).style.color, dark.text);
    expect(t.widget<AnimatedModalBarrier>(barrier).color.value, isNot(initial));
    Navigator.of(owner).pop();
    await t.pumpAndSettle();
    await route;
  });

  testWidgets(
    'the open settings prompt and scrim follow the system without losing edits',
    (t) async {
      await open(t);
      final prompt = SettingsPrompt();
      final route = prompt.show<void>(
        t.element(find.byType(CatalogSidebar)),
        '导入主题',
        (_) => const TextField(),
      );
      await t.pumpAndSettle();
      final editor = find
          .descendant(
            of: find.byType(TextField),
            matching: find.byType(EditableText),
          )
          .last;
      await t.enterText(editor, '#123456');
      final controller = t.widget<EditableText>(editor).controller;
      final title = find.text('导入主题');
      final barrier = find.byType(AnimatedModalBarrier);
      final initial = t.widget<AnimatedModalBarrier>(barrier).color.value;
      t.platformDispatcher.platformBrightnessTestValue = Brightness.dark;
      await t.pump();
      expect(t.element(title).rw.l3, RwTokens(dark: true).l3);
      expect(
        t
            .widget<Material>(
              find.ancestor(of: title, matching: find.byType(Material)).first,
            )
            .color,
        RwTokens(dark: true).l3,
      );
      expect(
        t.widget<AnimatedModalBarrier>(barrier).color.value,
        isNot(initial),
      );
      expect(t.widget<EditableText>(editor).controller, same(controller));
      expect(controller.text, '#123456');
      prompt.dismiss();
      await t.pumpAndSettle();
      await route;
    },
  );

  testWidgets(
    'menu and sidebar update on the same frame, including custom backgrounds and manual override',
    (t) async {
      await open(t);
      await t.tap(find.text('目录'));
      await t.pumpAndSettle();
      final menu = find.byType(ListView).last;
      final side = find
          .descendant(
            of: find.byType(CatalogSidebar),
            matching: find.byType(Container),
          )
          .first;
      void check(RwTokens tokens) {
        expect(surface(t, menu), tokens.l0);
        expect(
          (t.widget<Container>(side).decoration as BoxDecoration).color,
          tokens.l1,
        );
        expect(
          t.widget<Scaffold>(find.byType(Scaffold)).backgroundColor,
          tokens.l0,
        );
      }

      check(RwTokens());
      t.platformDispatcher.platformBrightnessTestValue = Brightness.dark;
      await t.pump();
      check(RwTokens(dark: true));
      const custom = {
        'light': {'background': '#ffedcc'},
      };
      await runtime.preferences.update({'mode': 'light', 'appearance': custom});
      await t.pump();
      check(RwTokens(appearance: custom));
      for (final brightness in [Brightness.light, Brightness.dark]) {
        t.platformDispatcher.platformBrightnessTestValue = brightness;
        await t.pump();
        check(RwTokens(appearance: custom));
      }
      await t.tap(find.descendant(of: menu, matching: find.text('项目')));
      await t.pumpAndSettle();
    },
  );
}
