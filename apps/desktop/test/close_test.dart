import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/local_agents.dart';
import 'package:rovewire_ui/rovewire_ui.dart';

import '../shared/lib/desktop.dart';
import '../shared/lib/window_channel.dart';
import '../windows/caption_buttons.dart';

class _Service implements WorkbenchChannel, ClientStorage {
  final records = <String, String?>{};
  Json? impact;
  bool ready = true;
  final events = StreamController<ClientEvent>();
  @override
  Future<String?> read(String key) async => records[key];
  @override
  Future<void> write(String key, String? value) async => records[key] = value;
  @override
  Stream<ClientEvent> connect() {
    events.add(const ClientEvent('hello', {'id': 'test', 'revision': 4}));
    return events.stream;
  }

  @override
  Future<void> close() => events.close();
  @override
  Future<Json> request(ClientRequest r) async {
    if (r.endpoint == Endpoint.status)
      return {
        'method': 'host_exchange',
        'revision': 4,
        'capability': 'host_session_v1_r4',
        'instance': 'local',
        'ready': ready,
        'gateway': {'state': ready ? 'ready' : 'starting'},
        if (impact != null) 'exitImpact': impact,
      };
    if (r.endpoint == Endpoint.catalog)
      return {'sessions': [], 'workspaces': [], 'hosts': <String, dynamic>{}};
    throw const ClientFailure('unsupported_capability');
  }
}

void main() {
  testWidgets(
    'saved exit confirms once for work, cancel keeps it open, idle exits directly',
    (t) async {
      const method = MethodChannel('rovewire/window.v1');
      final messenger = t.binding.defaultBinaryMessenger;
      final service = _Service();
      final resolutions = <String>[];
      var sequence = 0, id = 0;
      Json? pending;
      Json state() => {
        'v': 1,
        'epoch': 1,
        'seq': ++sequence,
        'presentation': 'visible',
        'tray': 'registered',
        'phase': pending == null ? 'ready' : 'deciding',
        'pending': pending,
        'frame': {'geometry': 1},
      };
      messenger.setMockMethodCallHandler(method, (c) async {
        if (c.method == 'resolveClose') {
          final fields = c.arguments as Fields;
          expect(fields['id'], id);
          pending = null;
          resolutions.add(fields['action'] as String);
        }
        return state();
      });
      addTearDown(() => messenger.setMockMethodCallHandler(method, null));
      final window = WindowChannel();
      await window.attach();
      final runtime = WorkbenchRuntime(
        channel: service,
        storage: service,
        localAgents: localAgents,
      );
      await t.pumpWidget(
        DesktopApp(window: window, runtime: runtime, controls: windowsControls),
      );
      await t.pumpAndSettle();
      expect(runtime.directory.online, isTrue);
      Future<void> request() async {
        pending = {'id': ++id, 'source': 'window'};
        await window.refresh();
        await window.refresh();
        await t.pumpAndSettle();
      }

      Future<void> choose(String label) async {
        await t.tap(find.text(label));
        await t.pumpAndSettle();
      }

      service.impact = {'activeTasks': 1, 'pending': 0, 'onlineDevices': 0};
      await request();
      expect(find.text('关闭 Rovewire？'), findsOneWidget);
      await choose('记住我的选择');
      await choose('取消');
      expect(runtime.preferences.value['closeBehavior'], isNot('exit'));
      await runtime.preferences.update({'closeBehavior': 'exit'});
      await request();
      expect(find.text('退出将中断任务'), findsOneWidget);
      expect(find.text('关闭 Rovewire？'), findsNothing);
      await choose('取消');
      expect(resolutions, ['cancel', 'cancel']);
      expect(runtime.directory.online, isTrue);
      service.impact = null;
      await request();
      expect(find.text('无法确认任务状态'), findsOneWidget);
      await choose('取消');
      service.impact = {'activeTasks': 0, 'pending': 0, 'onlineDevices': 0};
      service.ready = false;
      await request();
      expect(find.text('无法确认任务状态'), findsOneWidget);
      await choose('取消');
      service.ready = true;
      await request();
      expect(resolutions, ['cancel', 'cancel', 'cancel', 'cancel', 'exit']);
      expect(find.text('退出将中断任务'), findsNothing);
      await t.pumpWidget(const SizedBox());
    },
  );
}
