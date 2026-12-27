import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart';
import 'package:rovewire_ui/src/settings/settings.dart';

const local = {'id': 'demo-device', 'name': '本机', 'platform': 'win32'};
const grant = {'id': 'directory', 'path': 'D:/Demo/航线规划'};
const installed = {
  'agent': 'codex',
  'label': 'Codex',
  'id': 'installation-1',
  'selected': true,
  'enabled': true,
  'connected': true,
  'path': 'D:/Demo/codex.exe',
  'version': '1.0',
  'counts': {'workspaces': 3, 'sessions': 4},
};
const adapter = {
  'id': 'codex',
  'current': '2.0',
  'latest': '3.0',
  'rollback': '1.0',
  'available': true,
};
const managed = {
  'installations': [installed],
  'directories': [grant],
  'adapters': {
    'configured': false,
    'rows': [adapter],
  },
};
const status = <String, dynamic>{
  'environment': 'win32',
  'instance': 'demo',
  'gateway': {'state': 'ready'},
  'ready': true,
  'connections': managed,
  'lan': {'local': local},
  'agents': {
    'codex': {
      'host': 'codex',
      'label': 'Codex',
      'connected': true,
      'hostRef': 'local-codex',
      'version': '1.0',
    },
  },
};

class Harness {
  final key = GlobalKey<WorkbenchSettingsState>();
  Json view = {...status}, prefs = {};
  Json? session;
  bool online = true,
      desktop = false,
      visible = true,
      dark = false,
      high = false,
      reduce = false,
      workspaceBusy = false;
  int closed = 0;
  final calls = <(String, Json)>[];
  SettingsAction? handler;
  Future<String?> Function()? importTheme;
  Future<void> Function(String)? exportTheme;
  Future<void> Function()? exit;
  SettingsData get data => SettingsData.fromJson(
    view,
    {},
    prefs,
    connected: online,
    session: session,
    workspaceBusy: workspaceBusy,
  );
  Future<Json> action(String op, Json body) async {
    calls.add((op, body));
    if (handler != null) return handler!(op, body);
    if (op == 'preferences') prefs = {...prefs, ...body};
    return {};
  }

  Widget wrap(Widget child) => MaterialApp(
    home: RwTheme(
      tokens: RwTokens(
        dark: dark,
        highContrast: high,
        reducedMotion: reduce,
        appearance: object(prefs['appearance']),
      ),
      child: Material(child: child),
    ),
  );
  Future<void> show(
    WidgetTester tester, {
    String page = 'general',
    bool onboarding = false,
  }) async {
    await tester.pumpWidget(
      wrap(
        onboarding
            ? AgentOnboarding(
                data: data,
                onAction: action,
                onClose: () => closed++,
              )
            : WorkbenchSettings(
                key: key,
                data: data,
                onAction: action,
                onBack: () => closed++,
                initialPage: page,
                visible: visible,
                desktop: desktop,
                onImportTheme: importTheme,
                onExportTheme: exportTheme,
                onExit: exit,
              ),
      ),
    );
    await tester.pumpAndSettle();
  }
}

Future<void> resize(
  WidgetTester t, {
  double width = 1200,
  double height = 760,
}) async {
  addTearDown(() => t.binding.setSurfaceSize(null));
  addTearDown(t.view.resetPhysicalSize);
  addTearDown(t.view.resetDevicePixelRatio);
  t.view.devicePixelRatio = 1;
  t.view.physicalSize = Size(width, height);
  await t.binding.setSurfaceSize(Size(width, height));
  await t.pump();
}

Future<void> click(WidgetTester t, String text) async {
  final hit = find.text(text);
  expect(hit, findsWidgets, reason: text);
  await t.ensureVisible(hit.last);
  await t.pumpAndSettle();
  await t.tap(hit.last);
  await t.pumpAndSettle();
}
