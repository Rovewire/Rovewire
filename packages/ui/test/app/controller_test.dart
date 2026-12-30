import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/rovewire_ui.dart';

import '../support/hub.dart';

const _local = {'id': 'this-device', 'name': 'Controller'};
const _host = 'lan-0123456789abcdef-pi';
const _binding = 'lan-0123456789abcdef-binding';
const _connections = {
  'showOnboarding': true,
  'installations': [],
  'adapters': {'rows': []},
};

Hub _mixedService() {
  final hub = Hub();
  hub.status['connections'] = _connections;
  hub.status['lan'] = {'local': _local};
  hub.catalog['importScopes'] = {'pi': 'all'};
  return hub;
}

void main() {
  final unsupported = throwsA(
    isA<ClientFailure>().having(
      (e) => e.code,
      'code',
      'unsupported_capability',
    ),
  );

  test(
    'only the paired catalog and remote bindings reach the controller',
    () async {
      final hub = _mixedService();
      final channel = ControllerChannel(hub);
      addTearDown(channel.close);
      object(hub.status['agents'])[_host] = {'host': _host, 'offline': true};
      object(hub.catalog['hosts'])[_host] = {'state': 'offline'};
      for (final field in ['workspaces', 'sessions']) {
        (hub.catalog[field] as List).add({
          'host': _host,
          'workspaceId': 'allowed',
        });
      }
      final status = await channel.request(ClientRequest(Endpoint.status));
      final catalog = await channel.request(ClientRequest(Endpoint.catalog));
      expect(status, isNot(contains('connections')));
      expect(status['lan'], hub.status['lan']);
      expect(object(status['agents']).keys, [_host]);
      expect(object(catalog['hosts']).keys, [_host]);
      expect(catalog, isNot(contains('importScopes')));
      for (final field in ['workspaces', 'sessions']) {
        expect(objects(catalog[field]).single['host'], _host);
      }
      expect(hub.rows, hasLength(3));
      expect(hub.status, contains('connections'));
      hub.requests.clear();
      List<ClientRequest> operations(String host, String binding) => [
        ClientRequest(Endpoint.bind, body: {'host': host}),
        ClientRequest(Endpoint.create, body: {'host': host}),
        ClientRequest(Endpoint.session, key: binding, action: 'snapshot'),
        ClientRequest(Endpoint.subscribe, body: {'binding_id': binding}),
        ClientRequest(
          Endpoint.readResource,
          body: {
            'op': 'resource.read',
            'target': {'binding_id': binding},
          },
        ),
      ];
      for (final r in [
        ...operations('pi', 'binding-a'),
        ClientRequest(Endpoint.catalog, query: {'host': 'pi'}),
        ClientRequest(Endpoint.catalog, query: {'device': 'local'}),
        ClientRequest(Endpoint.pickWorkspace, key: 'pi'),
        ClientRequest(Endpoint.usage),
        ClientRequest(Endpoint.readResource, body: {'op': 'job.list'}),
      ]) {
        await expectLater(channel.request(r), unsupported);
      }
      expect(hub.requests, isEmpty);
      hub.handle = (_) => {'status': 'ok'};
      final remote = operations(_host, _binding);
      for (final r in remote) {
        await channel.request(r);
      }
      expect(hub.requests, remote);
    },
  );

  testWidgets('a service without LAN support offers diagnostics', (t) async {
    final runtime = WorkbenchRuntime(
      channel: Hub(),
      storage: MemoryStore(),
      localAgents: null,
    );
    await t.pumpWidget(RovewireApp(runtime: runtime));
    await t.pumpAndSettle();
    expect(find.text('配对与连接'), findsNothing);
    await t.tap(find.text('查看诊断'));
    await t.pumpAndSettle();
    expect(find.text('连接与诊断'), findsOneWidget);
    expect(find.text('打开 Agent 与连接'), findsNothing);
  });

  testWidgets(
    'local updates cannot restore onboarding or interrupt discovery',
    (t) async {
      final hub = _mixedService();
      hub.handle = (r) => r.endpoint == Endpoint.pairing
          ? {
              'local': _local,
              'discovered': [
                {'id': 'peer', 'name': 'Office'},
              ],
            }
          : null;
      final runtime = WorkbenchRuntime(
        channel: hub,
        storage: MemoryStore(),
        localAgents: null,
      );
      await t.pumpWidget(RovewireApp(runtime: runtime));
      await t.pumpAndSettle();
      expect(runtime.directory.online, isTrue);
      expect(runtime.catalog.value.agents, isEmpty);
      expect(runtime.catalog.value.canAdd, isFalse);
      expect(runtime.catalog.value.canImport, isFalse);
      expect(find.byTooltip('添加工作区'), findsNothing);
      await t.tap(find.text('配对与连接').first);
      await t.pumpAndSettle();
      expect(find.text('连接其他电脑'), findsOneWidget);
      expect(find.text('Agent 与连接'), findsNothing);
      expect(find.text('适配器更新'), findsNothing);
      expect(find.text('显示配对信息'), findsNothing);
      await t.tap(find.text('连接其他电脑'));
      await t.pumpAndSettle();
      expect(find.text('Office'), findsOneWidget);
      hub.emit('connections.changed', _connections);
      hub.emit('status.changed', hub.status);
      await t.pumpAndSettle();
      expect(find.text('Office'), findsOneWidget);
      expect(runtime.directory.status, isNot(contains('connections')));
      expect(
        hub.requests.where((r) => r.endpoint == Endpoint.connections),
        isEmpty,
      );
      final discovery = hub.requests.singleWhere(
        (r) => r.body['action'] == 'discover',
      );
      hub.requests.clear();
      for (final (op, action) in [
        ('connections', 'scan'),
        ('workspaces', 'add'),
        ('pairing', 'invite'),
        ('pairing', 'grants'),
      ]) {
        await expectLater(
          runtime.settingsAction(op, {'action': action, 'flow': -1}),
          unsupported,
        );
      }
      await t.pump();
      expect(hub.requests, isEmpty);
      await runtime.cancelPendingPairing();
      expect(hub.requests.single.body, {
        'action': 'cancel',
        'flow': discovery.body['flow'],
      });
      await t.tap(find.text('停止查找'));
      await t.pumpAndSettle();
    },
  );
}
