import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/workspace/workspace.dart';
import 'fixture.dart';

Widget host(
  Widget panel, {
  double width = 390,
  bool dark = false,
  bool highContrast = false,
  bool reducedMotion = true,
  double scale = 1,
  double font = 15,
  String preset = 'glacier',
  Key? boundary,
}) {
  final t = RwTokens(
    dark: dark,
    highContrast: highContrast,
    reducedMotion: reducedMotion,
    appearance: {'size': font.toInt(), 'preset': preset},
  );
  return MaterialApp(
    theme: ThemeData(fontFamily: 'RovewireSans'),
    home: Material(
      child: Builder(
        builder: (context) => MediaQuery(
          data: MediaQuery.of(
            context,
          ).copyWith(textScaler: TextScaler.linear(scale)),
          child: Align(
            alignment: Alignment.centerRight,
            child: SizedBox(
              width: width,
              height: double.infinity,
              child: RwTheme(
                tokens: t,
                child: RepaintBoundary(key: boundary, child: panel),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

Widget panel({
  double width = 390,
  WorkspaceData? data,
  String? path,
  WorkspaceAction? action,
  VoidCallback? close,
  VoidCallback? retry,
  VoidCallback? expand,
  Future<void> Function(String)? copy,
  ValueChanged<WorkspaceLocation>? locate,
  ValueChanged<Json>? media,
  bool expanded = false,
  bool dark = false,
  bool highContrast = false,
  bool reducedMotion = true,
  double scale = 1,
  WorkspaceTab tab = WorkspaceTab.files,
  Key? boundary,
}) => host(
  WorkspacePanel(
    data: data ?? projection(),
    onClose: close ?? () {},
    onAction: action ?? respond,
    initialPath: path,
    onExpand: expand,
    expanded: expanded,
    onCopy: copy,
    onRetry: retry,
    initialTab: tab,
    onLocate: locate,
    onMedia: media,
  ),
  width: width,
  dark: dark,
  highContrast: highContrast,
  reducedMotion: reducedMotion,
  scale: scale,
  boundary: boundary,
);

Future<void> tap(WidgetTester tester, Finder finder) async {
  await tester.tap(finder);
  await tester.pumpAndSettle();
}

Future<void> mountPanel(WidgetTester tester, Widget view) async {
  await tester.pumpWidget(view);
  await tester.pumpAndSettle();
}
