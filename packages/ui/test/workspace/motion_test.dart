import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/workspace/workspace.dart';
import 'fixture.dart';
import 'harness.dart';

// Inspect paint values at controlled frame times. The final layout bounds are
// already in place while the child is translating or fading.
Finder travel(Finder item) => find.ancestor(
  of: item,
  matching: find.byWidgetPredicate(
    (widget) => widget is Opacity && widget.alwaysIncludeSemantics,
  ),
);
double opacity(WidgetTester tester, Finder item) => tester
    .widgetList<Opacity>(travel(item))
    .map((w) => w.opacity)
    .reduce((a, b) => a < b ? a : b);
Future<void> click(WidgetTester tester, Finder finder) async {
  await tester.tap(finder);
  await tester.pump();
  await tester.pump();
}

void main() {
  final tokens = RwTokens();
  testWidgets(
    'pressing the tab button uses shared touch feedback without changing its hit box',
    (tester) async {
      await mountPanel(tester, panel(reducedMotion: false));
      final plus = find.byTooltip('新建标签页');
      final glyph = find.byIcon(LucideIcons.plus);
      double width() =>
          tester.getTopRight(glyph).dx - tester.getTopLeft(glyph).dx;
      final normal = width(), box = tester.getSize(plus);
      final pointer = await tester.startGesture(tester.getCenter(plus));
      await tester.pump(const Duration(milliseconds: 120));
      await tester.pump(tokens.press);
      expect(tester.getSize(plus), box);
      expect(width(), closeTo(normal * .97, .1));
      await pointer.cancel();
      await tester.pump();
      await tester.pump(tokens.release);
      expect(width(), closeTo(normal, .1));
      expect(tester.getSize(plus), box);
      expect(find.text('上下文'), findsNothing);
    },
  );

  testWidgets(
    'the menu reverses open-close-open in place, never changes layout size and accepts Escape',
    (tester) async {
      var closed = 0;
      await mountPanel(
        tester,
        panel(reducedMotion: false, close: () => closed++),
      );
      final add = find.byTooltip('新建标签页');
      final option = find.text('上下文');
      final fixed = tester.getRect(add);
      await click(tester, add);
      expect(option, findsOneWidget);
      final size = tester.getSize(travel(option).first);
      final start = tester.getTopLeft(option);
      await tester.pump(tokens.fast ~/ 4);
      final up = opacity(tester, option);
      expect(up, closeTo(RwTokens.quickCurve.transform(.25), .035));
      expect(tester.getSize(travel(option).first), size);
      await click(tester, add);
      await tester.pump(tokens.exit ~/ 5);
      final down = opacity(tester, option);
      expect(down, greaterThan(0));
      expect(down, lessThan(up));
      expect(tester.getSize(travel(option).first), size);
      await click(tester, add);
      expect(opacity(tester, option), closeTo(down, .02));
      await tester.pump(tokens.fast);
      expect(option, findsOneWidget);
      expect(opacity(tester, option), 1);
      expect(tester.getTopLeft(option).dy - start.dy, closeTo(4, .1));
      expect(tester.getSize(travel(option).first), size);
      expect(tester.getRect(add), fixed);
      final first = tester.widget<RwAction>(
        find
            .ancestor(of: find.text('文件'), matching: find.byType(RwAction))
            .first,
      );
      expect(
        first.focusNode?.hasFocus,
        isTrue,
        reason: 'focus returns to the first entry after reversal',
      );
      await tester.sendKeyEvent(LogicalKeyboardKey.escape);
      await tester.pump();
      expect(
        closed,
        0,
        reason: 'Escape goes to the popup and leaves the panel open',
      );
      await tester.pump(tokens.exit ~/ 2);
      expect(
        opacity(tester, option),
        closeTo(1 - RwTokens.quickCurve.transform(.5), .035),
        reason: 'the exit responds immediately',
      );
      await tester.pump(tokens.exit ~/ 2);
      if (option.evaluate().isNotEmpty)
        expect(opacity(tester, option), closeTo(0, .001));
      await tester.pumpAndSettle();
      expect(option, findsNothing);
      expect(closed, 0);
    },
  );

  testWidgets(
    'panel travel can be interrupted by another file and reduced motion settles on the same frame',
    (tester) async {
      int previews = 0;
      Widget view({bool reduced = false}) => panel(
        reducedMotion: reduced,
        action: (op, body) {
          if (body['action'] == 'preview') previews++;
          return respond(op, body);
        },
      );
      await mountPanel(tester, view());
      await click(tester, find.text('README.md'));
      final title = find.text('沿海航线');
      final start = tester.getTopLeft(title);
      final bounds = tester.getSize(travel(title).first);
      await tester.pump(tokens.panel ~/ 5);
      expect(
        opacity(tester, title),
        closeTo(RwTokens.panelCurve.transform(.2), .025),
      );
      expect(tester.getSize(travel(title).first), bounds);
      expect(tester.getTopLeft(title).dx, lessThan(start.dx));
      await click(tester, find.byTooltip('返回文件树'));
      expect(title, findsNothing);
      await click(tester, find.text('routes.json'));
      final latest = find.text('const value = 42;');
      expect(latest, findsOneWidget);
      expect(title, findsNothing);
      await tester.pumpWidget(view(reduced: true));
      expect(opacity(tester, latest), 1);
      expect(tester.getSize(travel(latest).first), bounds);
      expect(previews, 2);
      await click(tester, find.byTooltip('返回文件树'));
      expect(opacity(tester, find.text('routes.json').last), 1);
      await click(tester, find.text('src'));
      expect(find.text('index.ts'), findsOneWidget);
      expect(find.byType(AnimatedRotation), findsNothing);
      expect(previews, 2);
    },
  );

  testWidgets(
    'reduced motion interrupts an open menu and an in-flight disclosure without changing selection',
    (tester) async {
      await mountPanel(tester, panel(reducedMotion: false));
      await click(tester, find.text('src'));
      final arrow = find.byType(AnimatedRotation).first;
      expect(tester.widget<AnimatedRotation>(arrow).duration, tokens.fast);
      await click(tester, find.text('src'));
      expect(tester.widget<AnimatedRotation>(arrow).duration, tokens.exit);
      await click(tester, find.text('src'));
      await click(tester, find.byTooltip('新建标签页'));
      await tester.pump(tokens.fast ~/ 6);
      final option = find.text('上下文');
      expect(opacity(tester, option), lessThan(1));
      await tester.pumpWidget(panel());
      expect(opacity(tester, option), 1);
      expect(find.byType(AnimatedRotation), findsNothing);
      expect(find.text('index.ts'), findsOneWidget);
      await click(tester, option);
      expect(find.text('当前会话'), findsOneWidget);
      expect(opacity(tester, find.text('当前会话')), 1);
      expect(find.text('文件变更'), findsNothing);
    },
  );

  testWidgets(
    'diff opens with fast motion and disappears on a second tap or revocation immediately',
    (tester) async {
      Widget view(bool canRead) => panel(
        tab: WorkspaceTab.changes,
        reducedMotion: false,
        data: projection(rows: [event('x')], workspace: {'canRead': canRead}),
      );
      await mountPanel(tester, view(true));
      final doc = find.text('position.ts'),
          line = find.textContaining('anchor ??');
      await click(tester, doc);
      expect(line, findsOneWidget);
      final frame = tester.getSize(travel(line).first);
      await tester.pump(tokens.fast ~/ 5);
      expect(
        opacity(tester, line),
        closeTo(RwTokens.quickCurve.transform(.2), .04),
      );
      expect(tester.getSize(travel(line).first), frame);
      await click(tester, doc);
      expect(line, findsNothing);
      await click(tester, doc);
      await tester.pumpWidget(view(false));
      expect(doc, findsNothing);
      expect(line, findsNothing);
      expect(find.text('工作区暂不可用，请检查目录或访问权限'), findsOneWidget);
    },
  );

  testWidgets(
    'keyboard action during entry activates once and motion-off during exit removes the menu',
    (tester) async {
      await mountPanel(tester, panel(reducedMotion: false));
      final add = find.byTooltip('新建标签页');
      await click(tester, add);
      await tester.pump(tokens.fast ~/ 4);
      await tester.sendKeyEvent(LogicalKeyboardKey.arrowDown);
      await tester.pump();
      await tester.sendKeyEvent(LogicalKeyboardKey.enter);
      await tester.pump();
      expect(find.text('当前会话'), findsOneWidget);
      await tester.pump(tokens.exit ~/ 4);
      await tester.pumpWidget(panel());
      await tester.pump();
      expect(find.text('文件变更'), findsNothing);
      expect(find.byTooltip('关闭 上下文'), findsOneWidget);
      expect(find.text('当前会话'), findsOneWidget);
      expect(opacity(tester, find.text('当前会话')), 1);
      expect(tester.takeException(), isNull);
    },
  );

  testWidgets(
    'system motion changes settle the menu immediately, then revocation removes the overlay',
    (tester) async {
      addTearDown(
        tester.platformDispatcher.clearAccessibilityFeaturesTestValue,
      );
      await mountPanel(tester, panel(reducedMotion: false));
      final add = find.byTooltip('新建标签页'), option = find.text('上下文');
      await click(tester, add);
      await tester.pump(tokens.fast ~/ 6);
      expect(opacity(tester, option), lessThan(1));
      tester.platformDispatcher.accessibilityFeaturesTestValue =
          const FakeAccessibilityFeatures(disableAnimations: true);
      await tester.pump();
      expect(opacity(tester, option), 1);
      await tester.pumpWidget(
        panel(reducedMotion: false, data: projection(online: false)),
      );
      expect(option, findsNothing);
      expect(find.text('README.md'), findsNothing);
      expect(add, findsNothing);
      expect(find.text('工作区已离线，请检查连接'), findsOneWidget);
      expect(tester.takeException(), isNull);
    },
  );
}
