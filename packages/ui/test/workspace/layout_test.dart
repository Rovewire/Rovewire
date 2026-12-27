import 'package:flutter/services.dart' show FontLoader, rootBundle;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/workspace/workspace.dart';

import 'fixture.dart';
import 'harness.dart';

const _reference = String.fromEnvironment('WORKSPACE_GOLDEN_DIR');
const _frame = ValueKey('workspace-frame');

Future<void> _capture(String name) async {
  if (_reference.isEmpty) return;
  await expectLater(
    find.byKey(_frame),
    matchesGoldenFile(Uri.directory(_reference).resolve('$name.png')),
  );
}

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();
  setUpAll(() async {
    await (FontLoader(
      'RovewireSans',
    )..addFont(rootBundle.load('fonts/NotoSansSC.ttf'))).load();
    // The headless engine substitutes Ahem for missing system families.
    // Use the bundled fallback for code in the isolated layout fixture.
    await (FontLoader(
      RwTokens().mono,
    )..addFont(rootBundle.load('fonts/NotoSansSC.ttf'))).load();
    await (FontLoader('packages/lucide_icons_flutter/Lucide')..addFont(
          rootBundle.load('packages/lucide_icons_flutter/assets/lucide.ttf'),
        ))
        .load();
  });

  for (final dark in [false, true]) {
    final theme = dark ? 'dark' : 'light';
    testWidgets(
      '$theme docked panel preserves title, toolbar and tree geometry',
      (tester) async {
        tester.view.devicePixelRatio = 1;
        tester.view.physicalSize = const Size(1200, 760);
        addTearDown(tester.view.reset);
        Widget build({String? path}) => panel(
          width: 452,
          copy: (_) async {},
          expand: () {},
          path: path,
          boundary: _frame,
          dark: dark,
        );
        await mountPanel(tester, build());
        expect(
          tester.getRect(find.byKey(_frame)),
          const Rect.fromLTWH(748, 0, 452, 760),
        );
        expect(tester.getCenter(find.byTooltip('收起工作栏')).dy, closeTo(27, 1));
        expect(tester.getTopLeft(find.text('航线规划')).dx, closeTo(760, 1));
        expect(tester.getCenter(find.text('航线规划')).dy, closeTo(77, 1));
        expect(tester.getCenter(find.text('src')).dy, closeTo(159, 1));
        expect(
          tester.getCenter(find.text('test')).dy -
              tester.getCenter(find.text('src')).dy,
          30,
        );
        await _capture('tree-$theme');
        await tap(tester, find.text('README.md'));
        expect(
          tester.getTopLeft(find.text('README.md').last).dx,
          closeTo(792, 1),
        );
        expect(tester.getTopLeft(find.text('沿海航线')).dx, closeTo(765, 1));
        expect(tester.getTopLeft(find.text('沿海航线')).dy, closeTo(118, 1));
        expect(tester.getTopLeft(find.text('南岸码头')).dx, closeTo(785, 1));
        await _capture('preview-$theme');
        await mountPanel(
          tester,
          panel(
            width: 452,
            tab: WorkspaceTab.changes,
            boundary: _frame,
            data: projection(rows: [event('5')]),
            dark: dark,
            expand: () {},
          ),
        );
        await tap(tester, find.text('position.ts'));
        await _capture('diff-$theme');
        await mountPanel(
          tester,
          panel(
            width: 1200,
            expanded: true,
            expand: () {},
            copy: (_) async {},
            path: 'README.md',
            boundary: _frame,
            dark: dark,
          ),
        );
        expect(find.byType(TextField), findsOneWidget);
        // 1200 minus the 304 tree leaves a 896 wide preview. Center the
        // 768 reading box, then apply the work panel's 34 px inner padding.
        expect(tester.getTopLeft(find.text('沿海航线')).dx, closeTo(98, 1));
        await _capture('expanded-$theme');
      },
    );
  }

  testWidgets(
    'split boundary, mobile rotation and enlarged text keep just one preview request',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      addTearDown(tester.view.reset);
      var calls = 0;
      final long = 'src/${'长文件名' * 18}.md';
      for (final (width, height) in [
        (390, 844),
        (844, 390),
        (529, 760),
        (530, 760),
        (800, 760),
        (810, 760),
        (1000, 760),
        (1200, 760),
      ]) {
        tester.view.physicalSize = Size(width.toDouble(), height.toDouble());
        await mountPanel(
          tester,
          panel(
            width: width.toDouble(),
            expanded: true,
            dark: width.isEven,
            scale: 1.5,
            highContrast: true,
            path: long,
            copy: (_) async {},
            boundary: _frame,
            action: (op, body) async {
              if (body['action'] == 'preview') {
                calls++;
                return source(long, markdown);
              }
              return respond(op, body);
            },
          ),
        );
        expect(
          tester.getSize(find.byKey(_frame)),
          Size(width.toDouble(), height.toDouble()),
        );
        expect(
          find.byTooltip('返回文件树'),
          width < 530 ? findsOneWidget : findsNothing,
        );
        expect(
          find.byType(TextField),
          width < 530 ? findsNothing : findsOneWidget,
        );
        expect(find.text('沿海航线'), findsOneWidget);
        expect(tester.takeException(), isNull);
        if (width == 390 || width == 844) {
          expect(find.text('…'), findsOneWidget);
          await _capture('scaled-$width');
        }
        if (width == 390) {
          await tester.drag(find.byTooltip(long).last, const Offset(120, 0));
          await tester.pumpAndSettle();
          expect(find.text('…'), findsNothing);
          await tester.drag(find.byTooltip(long).last, const Offset(-240, 0));
          await tester.pumpAndSettle();
          expect(find.text('…'), findsOneWidget);
        }
      }
      expect(calls, 1);
    },
  );

  testWidgets(
    'context keeps the same Agent when switching tide light and dark',
    (tester) async {
      tester.view.devicePixelRatio = 1;
      tester.view.physicalSize = const Size(1200, 760);
      addTearDown(tester.view.reset);
      final data = projection(rows: [event('t')]);
      int reads = 0;
      final captures = <bool>{};
      for (final dark in [false, true, false]) {
        await mountPanel(
          tester,
          host(
            WorkspacePanel(
              data: data,
              initialTab: WorkspaceTab.context,
              onClose: () {},
              onAction: (op, body) async {
                reads++;
                return respond(op, body);
              },
            ),
            width: 452,
            dark: dark,
            preset: 'tide',
            boundary: _frame,
          ),
        );
        final badge = find.byType(AgentBadge);
        expect(badge, findsOneWidget);
        expect(tester.widget<AgentBadge>(badge).label, 'Pi');
        expect(tester.element(badge).rw.dark, dark);
        expect(
          tester.element(badge).rw.l0,
          RwTokens(dark: dark, appearance: const {'preset': 'tide'}).l0,
        );
        expect(find.text('position.ts'), findsOneWidget);
        expect(tester.takeException(), isNull);
        if (captures.add(dark))
          await _capture(dark ? 'context-tide-dark' : 'context-tide-light');
      }
      expect(reads, 1);
    },
  );
}
