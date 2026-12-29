import 'dart:convert';
import 'package:flutter/services.dart' show LogicalKeyboardKey;
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/design/components.dart' show Text;
import 'package:rovewire_ui/src/settings/controls.dart';
import 'package:rovewire_ui/src/settings/settings.dart';
import 'support.dart';

const session = <String, dynamic>{
  'key': 'demo-key',
  'host': 'codex',
  'hostRef': 'local-codex',
  'mode': 'continue',
  'source': 'native',
  'sessionId': 'thread-secret',
  'bindingId': 'binding-secret',
  'workspaceId': 'demo-workspace',
  'cut': '9',
  'model': {'provider_id': 'demo', 'model_id': 'Atlas 3'},
  'permissions': {'current': 'workspace-write', 'live': true},
  'features': ['model.select', 'reasoning.select', 'changes.summary'],
  'attachmentPolicy': {'images': true, 'files': true},
  'rows': [
    {'kind': 'gap', 'cursor': '5', 'code': 'gap-detected'},
    {'kind': 'user', 'text': 'message-secret'},
  ],
  'telemetry': {
    'active': {
      'requestId': 'request-secret',
      'submitAt': 100,
      'firstDeltaAt': 125,
      'deltaCount': 2,
      'totalChars': 10,
    },
  },
};
const file = <String, dynamic>{
  'resource_id': 'doc',
  'kind': 'file',
  'media_type': 'application/octet-stream',
  'name': 'D:/Hidden/plan.md',
  'bytes': 1024,
};
const image = <String, dynamic>{
  'resource_id': 'img',
  'kind': 'image',
  'media_type': 'image/png',
  'name': 'photo.png',
  'bytes': 512,
};

void main() {
  testWidgets(
    'ready gateway distinguishes discovered, in-flight and offline agents',
    (t) async {
      final h = Harness();
      await resize(t, width: 390, height: 710);
      final candidate = {
        ...installed,
        'selected': false,
        'enabled': false,
        'connected': false,
      };
      var manage = 0;
      Future<void> render({bool scan = false, Json extra = const {}}) async {
        h.view = {
          ...status,
          'agents': {},
          'connections': {
            ...managed,
            'scanning': scan,
            'installations': [
              {...candidate, ...extra},
              {...candidate, 'id': 'installation-2'},
              {
                ...candidate,
                'id': 'ignored',
                'agent': 'hidden',
                'label': 'Ignored',
                'ignored': true,
              },
              {
                ...candidate,
                'id': 'removed',
                'agent': 'missing',
                'label': 'Missing',
                'missing': true,
              },
            ],
          },
        };
        await t.pumpWidget(
          h.wrap(
            DiagnosticsDrawer(
              data: h.data,
              onClose: () {},
              onManageAgents: () {
                manage++;
              },
            ),
          ),
        );
        await t.pumpAndSettle();
      }

      await render();
      expect(find.text('Gateway 已就绪'), findsOneWidget);
      expect(find.text('尚未连接 Agent'), findsOneWidget);
      expect(find.text('已发现 1 种本机 Agent'), findsOneWidget);
      expect(find.text('Codex'), findsOneWidget);
      expect(find.text('Ignored'), findsNothing);
      expect(find.text('Missing'), findsNothing);
      expect(find.textContaining('codex.exe'), findsNothing);
      await click(t, '打开 Agent 与连接');
      expect(manage, 1);
      await render(scan: true);
      expect(find.text('正在扫描本机 Agent'), findsOneWidget);
      await render(extra: {'phase': 'cancelling'});
      expect(find.text('正在取消连接…'), findsOneWidget);
      await render(extra: {'error': 'invalid_request'});
      expect(find.text('连接异常'), findsOneWidget);
      h.online = false;
      await render();
      expect(find.text('Gateway 状态待更新'), findsOneWidget);
      expect(find.text('等待服务恢复后更新'), findsOneWidget);
      expect(find.text('打开 Agent 与连接'), findsNothing);
      expect(t.takeException(), isNull);
    },
  );
  testWidgets(
    'offline channel, retry and anonymized export never echo identifiers or service values',
    (t) async {
      final h = Harness();
      await resize(t, width: 390, height: 620);
      final data = SettingsData.fromJson(
        {
          ...status,
          'gateway': {'state': 'error', 'error': 'raw-secret'},
          'environment': 'env-secret',
          'lan': {
            'local': local,
            'invite': {'code': 'invite-secret'},
          },
        },
        {},
        {},
        session: session,
        inbox: [file],
        connected: false,
        channelLabel: '本机通道',
      );
      var retry = 0, copy = '';
      await t.pumpWidget(
        h.wrap(
          DiagnosticsDrawer(
            data: data,
            onClose: () {},
            onRetry: () async {
              retry++;
            },
            onExport: (text) async {
              copy = text;
            },
          ),
        ),
      );
      await t.pumpAndSettle();
      expect(find.text('本机通道 重连中'), findsOneWidget);
      expect(find.textContaining('raw-secret'), findsNothing);
      await click(t, '重试');
      expect(retry, 1);
      await t.tap(find.byTooltip('复制脱敏诊断'));
      await t.pumpAndSettle();
      expect(jsonDecode(copy)['gapCount'], 1);
      for (final value in [
        'secret',
        'plan.md',
        'workspace',
        'codex',
        'Atlas',
        'demo',
      ]) {
        expect(copy, isNot(contains(value)));
      }
      expect(find.text('已复制脱敏诊断。'), findsOneWidget);
    },
  );

  testWidgets(
    'diagnostic protocol fields, bounded timings and negotiated capabilities are separate from chat text',
    (t) async {
      final h = Harness()..session = session;
      await resize(t, width: 390, height: 570);
      var closed = 0;
      await t.pumpWidget(
        h.wrap(
          DiagnosticsDrawer(
            data: h.data,
            onClose: () {
              closed++;
            },
          ),
        ),
      );
      await t.pumpAndSettle();
      await click(t, '协议与时序');
      expect(find.text('demo / Atlas 3'), findsOneWidget);
      expect(find.text('thread-secret'), findsOneWidget);
      expect(find.text('25 ms'), findsOneWidget);
      expect(find.text('streaming'), findsOneWidget);
      expect(find.textContaining('gap-detected'), findsOneWidget);
      expect(find.textContaining('message-secret'), findsNothing);
      expect(find.text('已协商能力 (3)'), findsOneWidget);
      await t.sendKeyEvent(LogicalKeyboardKey.home);
      await t.pumpAndSettle();
      expect(find.text('运行环境'), findsOneWidget);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(closed, 1);
    },
  );

  testWidgets(
    'inbox saves by ID, enforces attachment policy, paginates and permits removal under read-only policy',
    (t) async {
      final h = Harness();
      await resize(t, width: 390, height: 720);
      final toggled = <(String, String, bool)>[];
      var saved = '', picked = 0;
      Future<void> show(
        Json current, {
        Set<String> selected = const {},
        bool connected = true,
      }) async {
        final data = SettingsData.fromJson(
          status,
          {},
          {},
          session: current,
          connected: connected,
          selectedFiles: selected,
          inbox: [
            file,
            image,
            for (var i = 2; i < 31; i++)
              {...file, 'resource_id': '$i', 'name': '$i.md'},
          ],
        );
        await t.pumpWidget(
          h.wrap(
            DiagnosticsDrawer(
              data: data,
              onClose: () {},
              initialTab: 'files',
              onToggleFileAttachment: (key, id, value) async =>
                  toggled.add((key, id, value)),
              onPickFiles: () async {
                picked++;
              },
              onSaveFileCopy: (id) async {
                saved = id;
              },
            ),
          ),
        );
        await t.pumpAndSettle();
      }

      await show({...session, 'imageInputDisabled': true});
      expect(find.textContaining('D:/Hidden'), findsNothing);
      await t.tap(find.byType(Tick).at(1));
      await t.pumpAndSettle();
      expect(toggled, isEmpty);
      await t.tap(find.byType(Tick).first);
      await t.pumpAndSettle();
      expect(toggled.single, ('demo-key', 'doc', true));
      await click(t, '添加文件');
      expect(picked, 1);
      await t.tap(find.text('另存').first);
      await t.pumpAndSettle();
      expect(saved, 'doc');
      expect(find.text('30.md'), findsNothing);
      await click(t, '显示更多文件');
      expect(find.text('30.md'), findsOneWidget);
      await show({...session, 'mode': 'read'}, selected: {'doc'});
      await t.ensureVisible(find.byType(Tick).first);
      await t.pumpAndSettle();
      await t.tap(find.byType(Tick).first);
      await t.pumpAndSettle();
      expect(toggled.last, ('demo-key', 'doc', false));
      await show({...session, 'offline': true});
      await t.tap(find.byType(Tick).first);
      await t.pumpAndSettle();
      expect(toggled, hasLength(2));
      await show(session, connected: false);
      await t.tap(find.byType(Tick).first);
      await t.pumpAndSettle();
      expect(toggled, hasLength(2));
    },
  );

  testWidgets(
    'embedded diagnostics leave navigation to the parent and switch content without a second header',
    (t) async {
      await resize(t, width: 390, height: 590);
      final h = Harness()..session = session;
      var closed = 0;
      Future<void> show(String tab) async {
        await t.pumpWidget(
          h.wrap(
            DiagnosticsDrawer(
              data: h.data,
              embedded: true,
              initialTab: tab,
              onClose: () => closed++,
              onExport: (_) async {},
              fileContext: const Text('文件上下文'),
            ),
          ),
        );
        await t.pumpAndSettle();
        expect(find.text('连接与诊断'), findsNothing);
        expect(find.text('协议与时序'), findsNothing);
        expect(find.byTooltip('返回设置'), findsNothing);
        expect(find.byTooltip('复制脱敏诊断'), findsNothing);
      }

      await show('overview');
      expect(find.text('运行环境'), findsOneWidget);
      await show('session');
      expect(find.text('thread-secret'), findsOneWidget);
      expect(find.text('运行环境'), findsNothing);
      await show('files');
      expect(find.text('thread-secret'), findsNothing);
      expect(find.text('摘要'), findsNothing);
      expect(find.text('文件上下文'), findsOneWidget);
      expect(find.text('收发箱'), findsOneWidget);
      await t.sendKeyEvent(LogicalKeyboardKey.escape);
      await t.pumpAndSettle();
      expect(closed, 0);
      await show('unknown');
      expect(find.text('运行环境'), findsOneWidget);
    },
  );
}
