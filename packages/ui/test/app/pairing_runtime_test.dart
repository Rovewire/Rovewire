import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/local_agents.dart';
import 'package:rovewire_ui/rovewire_ui.dart';

import '../support/hub.dart';

void main() {
  late Hub hub;
  late WorkbenchRuntime runtime;
  Future<void> start(WidgetTester t) async {
    hub = Hub();
    hub.handle = (r) =>
        r.endpoint == Endpoint.pairing ? <String, dynamic>{} : null;
    runtime = WorkbenchRuntime(
      localAgents: localAgents,
      channel: hub,
      storage: MemoryStore(),
    );
    addTearDown(runtime.dispose);
    await runtime.start();
    await t.pump();
    expect(runtime.directory.online, isTrue);
    hub.requests.clear();
  }

  Future<Json> pair(String action, int id) =>
      runtime.settingsAction('pairing', {'action': action, 'flow': id});

  testWidgets('watching an invitation never replays loaded catalog pages', (
    t,
  ) async {
    await start(t);
    await pair('invite', 1);
    await t.pump();
    for (var i = 0; i < 12; i++) {
      await pair('inspect', 1);
      await t.pump(const Duration(seconds: 1));
    }
    await pair('cancel', 1);
    await t.pump();
    final scans = hub.requests
        .where((r) => r.endpoint == Endpoint.catalog)
        .length;
    expect(scans, 0);
    await runtime.settingsAction('pairing', {
      'action': 'grants',
      'revision': 'updated',
    });
    await t.pump();
    expect(
      hub.requests.where((r) => r.endpoint == Endpoint.catalog),
      hasLength(1),
    );
  });

  testWidgets('a delayed tray cancellation cannot forget the newer flow', (
    t,
  ) async {
    await start(t);
    final delayed = Completer<Json>();
    hub.handle = (r) {
      if (r.endpoint != Endpoint.pairing) return null;
      if (r.body['action'] == 'cancel' && r.body['flow'] == 4)
        return delayed.future;
      return <String, dynamic>{};
    };
    await runtime.cancelPendingPairing();
    expect(hub.requests, isEmpty);
    await pair('invite', 4);
    final hidden = runtime.cancelPendingPairing();
    await pair('discover', 5);
    delayed.complete({});
    await hidden;
    await runtime.cancelPendingPairing();
    await runtime.cancelPendingPairing();
    expect(
      hub.requests
          .where((r) => r.body['action'] == 'cancel')
          .map((r) => r.body['flow']),
      [4, 5],
    );
  });
}
