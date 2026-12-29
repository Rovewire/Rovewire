import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/directory.dart';
import 'package:rovewire_ui/src/core/json.dart';

import '../support/hub.dart';
import 'session_test.dart' show Desk, fails;

void main() {
  testWidgets('only manual retry reopens the current desktop gateway', (
    t,
  ) async {
    final hub = Hub();
    final directory = DirectoryController(ClientApi(hub));
    addTearDown(directory.dispose);
    final gateway = hub.status['gateway'];
    hub.status['gateway'] = {'state': 'error', 'retryable': true};
    hub.handle = (request) {
      if (request.endpoint != Endpoint.connections) return null;
      expect(request.body, {
        'action': 'retry-gateway',
        'instance': hub.status['instance'],
      });
      hub.status['gateway'] = gateway;
      return <String, dynamic>{};
    };
    await directory.connect();
    await t.pump();
    await t.pump(const Duration(seconds: 2));
    expect(directory.problem, isNotNull);
    expect(hub.requests.every((r) => r.isRead), isTrue);
    await Future.wait([directory.retry(), directory.retry()]);
    await t.pump();
    expect(directory.online, isTrue);
    expect(hub.requests.where((r) => !r.isRead), hasLength(1));
  });

  for (final revision in [3, 4]) {
    for (final compact in [false, true]) {
      testWidgets('R$revision event handshake, compact = $compact', (t) async {
        final hub = Hub();
        hub.status.addAll({
          'revision': revision,
          'capability': 'host_session_v1_r$revision',
        });
        hub.fixture['hello'] = {
          'id': 'event-client',
          'revision': revision,
          if (!compact) ...hub.status,
        };
        final desk = Desk(hub, MemoryStore());
        addTearDown(desk.dispose);
        await desk.run(t);
        expect(desk.session.online, isTrue);
        expect(hub.requests.first.endpoint, Endpoint.status);
      });
    }
    testWidgets('session R$revision works behind a revision 3 hello', (
      t,
    ) async {
      final hub = Hub();
      hub.status.addAll({
        'revision': revision,
        'capability': 'host_session_v1_r$revision',
      });
      final desk = Desk(hub, MemoryStore());
      addTearDown(desk.dispose);
      expect(object(hub.fixture['hello'])['revision'], 3);
      await desk.run(t);
      expect(desk.directory.status['revision'], revision);
      expect(desk.session.current!.key, 'binding-a');
      expect(hub.count('submit'), 0);
    });
  }

  testWidgets('invalid hello never starts a status or catalog read', (t) async {
    for (final change in <Json>[
      {'id': ''},
      {'id': ' '},
      {'revision': 5},
      {'revision': '3'},
      {'revision': 4, 'capability': 'host_session_v1_r3'},
      {'revision': 3, 'capability': 'host_session_v1_r4'},
      {'capability': null},
      {'method': 'other'},
    ]) {
      final hub = Hub();
      object(hub.fixture['hello']).addAll(change);
      final desk = Desk(hub, MemoryStore());
      addTearDown(desk.dispose);
      await desk.directory.connect();
      await t.pump();
      expect(
        desk.directory.phase,
        ConnectionPhase.incompatible,
        reason: '$change',
      );
      expect(hub.requests, isEmpty);
    }
  });

  test(
    'status rejects crossed, unknown, malformed and incomplete pairs',
    () async {
      final hub = Hub();
      final api = ClientApi(hub);
      final original = {...hub.status};
      for (final (revision, capability) in <(Object?, Object?)>[
        (3, 'host_session_v1_r4'),
        (4, 'host_session_v1_r3'),
        (2, 'host_session_v1_r2'),
        (5, 'host_session_v1_r5'),
        (4, 'host_session_v1_r4 '),
        ('4', 'host_session_v1_r4'),
        (4.0, 'host_session_v1_r4'),
        (null, 'host_session_v1_r3'),
        (3, null),
      ]) {
        hub.status
          ..remove('capability')
          ..remove('revision')
          ..addAll({
            if (revision != null) 'revision': revision,
            if (capability != null) 'capability': capability,
          });
        await expectLater(
          api.status(),
          fails('incompatible'),
          reason: '$revision / $capability',
        );
      }
      for (final change in [
        {'method': 'other'},
        {'instance': ''},
      ]) {
        hub.status.addAll({...original, ...change});
        await expectLater(api.status(), fails('incompatible'));
      }
    },
  );
}
