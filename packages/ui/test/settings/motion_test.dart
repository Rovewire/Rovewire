import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/settings/controls.dart';
import 'package:rovewire_ui/src/settings/motion.dart';
import 'package:rovewire_ui/src/settings/settings.dart';
import 'support.dart';

void main() {
  testWidgets(
    'choice menu reverses while entering, keeps final layout and lets Escape close only the menu',
    (t) async {
      final h = Harness();
      await resize(t, width: 390, height: 600);
      final changed = <Object>[];
      await t.pumpWidget(
        h.wrap(
          Center(
            child: Choice(
              '分组',
              const {'a': '选项 A', 'b': '选项 B'},
              'a',
              changed.add,
            ),
          ),
        ),
      );
      final trigger = find.byType(Choice);
      final transition = find.byType(SettingsTransition);
      double value() => t.widget<SettingsTransition>(transition).progress.value;
      final original = t.getSize(trigger);
      await t.tap(trigger);
      await t.pump();
      await t.pump(const Duration(milliseconds: 50));
      final size = t.getSize(transition);
      final entering = value();
      expect(entering, inExclusiveRange(0, 1));
      await t.tap(trigger);
      await t.pump();
      await t.pump(const Duration(milliseconds: 15));
      final leaving = value();
      expect(leaving, inExclusiveRange(0, entering));
      await t.tap(trigger);
      await t.pump();
      await t.pump(const Duration(milliseconds: 25));
      expect(value(), greaterThan(leaving));
      expect(t.getSize(transition), size);
      await t.pumpAndSettle();
      expect(t.getSize(trigger), original);
      expect(t.getSize(transition), size);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(find.text('选项 B'), findsNothing);
      expect(changed, isEmpty);
      await t.tap(trigger);
      await t.pumpAndSettle();
      await t.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await t.pumpAndSettle();
      await t.sendKeyEvent(LogicalKeyboardKey.enter);
      await t.pumpAndSettle();
      expect(changed, ['b']);
    },
  );

  testWidgets(
    'drawer position animates without resizing and reduced motion completes immediately without replay',
    (t) async {
      final h = Harness();
      await resize(t);
      var shown = true;
      Widget view() => h.wrap(
        RwPanelSlot<String>(
          value: shown ? 'overview' : null,
          builder: (tab, active) => DiagnosticsDrawer(
            data: h.data,
            initialTab: tab,
            handleBack: active,
            onClose: () {},
          ),
        ),
      );
      await t.pumpWidget(view());
      final transition = find.byType(SidePanel);
      double value() => t
          .widget<Opacity>(
            find
                .descendant(of: transition, matching: find.byType(Opacity))
                .first,
          )
          .opacity;
      final text = find.text('运行环境');
      final start = t.getTopLeft(text);
      final size = t.getSize(transition);
      await t.pump(const Duration(milliseconds: 64));
      expect(value(), inExclusiveRange(0, 1));
      expect(t.getTopLeft(text).dx, lessThan(start.dx));
      expect(t.getSize(transition), size);
      h.reduce = true;
      await t.pumpWidget(view());
      expect(value(), 1);
      expect(t.getTopLeft(text).dx, closeTo(start.dx - 12, .01));
      expect(t.getSize(transition), size);
      h.reduce = false;
      await t.pumpWidget(view());
      expect(value(), 1);
      shown = false;
      await t.pumpWidget(view());
      await t.pump(const Duration(milliseconds: 80));
      final exit = value();
      expect(exit, inExclusiveRange(0, 1));
      expect(t.getTopLeft(text).dx, inExclusiveRange(start.dx - 12, start.dx));
      expect(text.hitTestable(), findsNothing);
      shown = true;
      await t.pumpWidget(view());
      expect(value(), closeTo(exit, .001));
      await t.pumpAndSettle();
      expect(value(), 1);
      shown = false;
      await t.pumpWidget(view());
      await t.pumpAndSettle();
      expect(find.byType(DiagnosticsDrawer, skipOffstage: false), findsNothing);
    },
  );

  testWidgets(
    'motion changes during onboarding keep the same connection scan',
    (t) async {
      final h = Harness();
      await resize(t);
      Widget view() => h.wrap(
        AgentOnboarding(data: h.data, onClose: () {}, onAction: h.action),
      );
      await t.pumpWidget(view());
      await t.pump(const Duration(milliseconds: 33));
      h.reduce = true;
      await t.pumpWidget(view());
      h.reduce = false;
      await t.pumpWidget(view());
      await t.pumpAndSettle();
      expect(h.calls.map((e) => e.$2['action']), ['scan']);
    },
  );

  testWidgets('reduced motion skips dropdown and confirmation transitions', (
    t,
  ) async {
    final h = Harness()..reduce = true;
    await resize(t);
    await h.show(t);
    await t.tap(find.text('工作区 → 会话'));
    await t.pump();
    expect(find.text('Agent → 工作区 → 会话'), findsOneWidget);
    for (final transition in t.widgetList<SettingsTransition>(
      find.byType(SettingsTransition),
    )) {
      expect(transition.progress.value, 1);
    }
    await t.tap(find.text('Agent → 工作区 → 会话'));
    await t.pump();
    expect(find.text('Agent → 工作区 → 会话'), findsNothing);
    expect(h.prefs['grouping'], 'agent-workspace');
    await click(t, '工作区');
    await t.tap(find.byTooltip('移除工作区 D:/Demo/航线规划'));
    await t.pump();
    final route = ModalRoute.of(t.element(find.text('确认移除')))!;
    expect(route.transitionDuration, Duration.zero);
    expect(route.reverseTransitionDuration, Duration.zero);
    await t.tap(find.text('取消'));
    await t.pump();
    await t.pump();
    expect(find.text('确认移除'), findsNothing);
  });

  testWidgets(
    'search, palette and theme import never enroll in platform autofill',
    (t) async {
      final h = Harness();
      await resize(t);
      await h.show(t, page: 'appearance');
      void checkFields(int count) {
        final fields = t.widgetList<TextField>(find.byType(TextField));
        expect(fields, hasLength(count));
        expect(fields.map((f) => f.autofillHints), everyElement(isNull));
        final editors = t.widgetList<EditableText>(find.byType(EditableText));
        expect(editors, hasLength(count));
        expect(editors.map((f) => f.autofillHints), everyElement(isNull));
      }

      checkFields(4);
      await click(t, '导入');
      checkFields(5);
      await click(t, '取消');
      checkFields(4);
    },
  );

  testWidgets(
    'settings popup accepts keyboard cancellation mid-entry, returning focus to the underlying settings',
    (t) async {
      final h = Harness();
      await resize(t);
      await h.show(t, page: 'workspaces');
      final remove = find.byTooltip('移除工作区 D:/Demo/航线规划');
      await t.tap(remove);
      await t.pump();
      await t.pump(const Duration(milliseconds: 46));
      final prompt = find.text('确认移除');
      final route = ModalRoute.of(t.element(prompt))!;
      expect(route.transitionDuration, t.element(remove).rw.fast);
      expect(route.reverseTransitionDuration, t.element(remove).rw.exit);
      expect(route.animation!.value, inExclusiveRange(0, 1));
      final before = t.getSize(prompt);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pump();
      expect(route.animation!.status, AnimationStatus.reverse);
      expect(t.getSize(prompt), before);
      await t.pumpAndSettle();
      expect(prompt, findsNothing);
      expect(h.calls, isEmpty);
      expect(h.closed, 0);
      await t.tap(remove);
      await t.pumpAndSettle();
      expect(prompt, findsOneWidget);
      await click(t, '取消');
    },
  );

  testWidgets(
    'disabling motion while editing a color preserves the selection and current focus',
    (t) async {
      final h = Harness();
      await resize(t);
      await h.show(t, page: 'appearance');
      final field = find.byType(TextField).at(1);
      await t.enterText(field, 'ab12');
      final before = t.widget<TextField>(field);
      final editing = before.controller!.value;
      h.reduce = true;
      await h.show(t, page: 'appearance');
      final after = t.widget<TextField>(field);
      expect(after.focusNode!.hasFocus, isTrue);
      expect(after.controller!.value, editing);
      expect(h.calls, isEmpty);
    },
  );
}
