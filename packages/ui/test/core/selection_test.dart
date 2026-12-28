import 'dart:async';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/client.dart';
import 'package:rovewire_ui/src/core/session.dart';
import '../support/hub.dart';
import 'session_test.dart' show Desk, fails;

void main() {
  late Hub hub;
  late Desk desk;
  late MemoryStore store;
  setUp(() {
    hub = Hub();
    store = MemoryStore();
    desk = Desk(hub, store);
  });
  tearDown(() => desk.dispose());

  Json grants(String id) => {
    'directories': [
      {'id': id},
    ],
  };

  ClientFailure failedFirstRead(ClientRequest request) {
    final id = request.body['requestId'];
    return ClientFailure.response({
      'code': 'outcome_unknown',
      'effect': 'unknown',
      'stage': 'refresh',
      'requestId': id,
      'confirmed': {
        'bindingId': 'binding-b',
        'sessionId': 'session-b',
        'receipt': {
          'receipt_id': id,
          'state': 'completed',
          'effect': 'applied',
        },
      },
    }, 422);
  }

  testWidgets('first import resumes the confirmed binding with reads only', (
    t,
  ) async {
    await desk.run(t);
    final target = hub.rows[1]
      ..remove('boundKey')
      ..remove('sessionId');
    var admissions = 0, partials = 0;
    hub.handle = (request) {
      if (request.endpoint == Endpoint.bind) {
        admissions++;
        target.addAll({'boundKey': 'binding-b', 'sessionId': 'session-b'});
        throw failedFirstRead(request);
      }
      if (request.key == 'binding-b' &&
          request.action == 'snapshot' &&
          partials < 3) {
        partials++;
        throw ClientFailure.response({
          'code': 'backpressure',
          'effect': 'none',
          'historyProgress': '${8192 * partials}',
        }, 422);
      }
      return null;
    };
    await desk.session.open(target);
    await t.pump();
    expect(desk.session.current?.key, 'binding-b');
    expect(partials, 3);
    expect(admissions, 1);
    expect(desk.session.message, isNull);
  });

  testWidgets(
    'explicit bind after an unavailable first read retains its identity',
    (t) async {
      await desk.run(t);
      final target = hub.rows[1]
        ..remove('boundKey')
        ..remove('sessionId');
      final ids = <String>[];
      hub.handle = (request) {
        if (request.endpoint == Endpoint.bind) {
          ids.add(string(request.body['requestId']));
          if (ids.length == 1) throw failedFirstRead(request);
          return {'session': hub.snapshots['binding-b']};
        }
        return null;
      };
      await desk.session.open(target);
      await t.pump();
      expect(ids, hasLength(1));
      expect(desk.session.current, isNull);
      await desk.session.open(target);
      expect(ids, hasLength(2));
      expect(ids.first, isNotEmpty);
      expect(ids.last, ids.first);
      expect(desk.session.current?.key, 'binding-b');
    },
  );

  for (final operation in ['create', 'fork']) {
    testWidgets(
      'an acknowledged $operation is recovered with reads, without another admission',
      (t) async {
        final capabilities = object(
          hub.snapshots['binding-a']!['capabilities'],
        );
        object(capabilities['operations'])['session.fork_latest'] = {
          'enabled': true,
        };
        await desk.run(t);
        var admissions = 0;
        hub.handle = (r) {
          if (r.endpoint == Endpoint.create || r.action == 'fork') {
            admissions++;
            throw failedFirstRead(r);
          }
          return null;
        };
        final session = desk.session;
        final created = await session.create(
          'pi',
          'workspace-a',
          source: operation == 'fork' ? session.current : null,
        );
        expect(admissions, 1);
        expect(created, isTrue);
        expect(session.current?.key, 'binding-b');
        expect(hub.count('submit'), 0);
        await t.pump();
      },
    );
  }

  testWidgets('a late status read does not restore a cancelled connection', (
    t,
  ) async {
    Json state(String phase) => {
      ...grants('workspace-a'),
      'installations': [
        {'id': 'app', 'agent': 'codex', 'phase': phase},
      ],
    };
    hub.status['connections'] = state('start');
    await desk.run(t);
    final stale = Completer<Json>(), current = Completer<Json>();
    var calls = 0;
    hub.handle = (r) => r.endpoint == Endpoint.status
        ? (++calls == 1 ? stale.future : current.future)
        : null;
    final refresh = desk.directory.refresh();
    await t.pump();
    hub.emit('connections.changed', state('cancelling'));
    await t.pump();
    expect(desk.directory.status['connections'], state('cancelling'));
    stale.complete({...hub.status});
    await t.pump();
    expect(desk.directory.status['connections'], state('cancelling'));
    current.complete({...hub.status, 'connections': state('')});
    await t.pump();
    await refresh;
    expect(desk.directory.status['connections'], state(''));
    expect(desk.directory.online, isTrue);
    expect(calls, 2);
  });

  for (final source in ['connections.changed', 'status.changed', 'refresh']) {
    testWidgets(
      'revoked workspace blocks every write before delayed catalog ($source)',
      (t) async {
        hub.status['connections'] = grants('workspace-a');
        await desk.run(t);
        desk.edit('保存在原工作区');
        final session = desk.session;
        final version = session.selection;
        final catalog = Completer<Json>();
        hub.handle = (r) =>
            r.endpoint == Endpoint.catalog ? catalog.future : null;
        hub.status['connections'] = grants('workspace-b');
        if (source == 'refresh') {
          unawaited(desk.directory.refresh());
        } else {
          hub.emit(
            source,
            source == 'connections.changed'
                ? object(hub.status['connections'])
                : hub.status,
          );
        }
        await t.pump();
        expect(session.current, isNull);
        expect(session.writable, isFalse);
        await expectLater(
          session.action('submit', {'text': 'ignored'}, version: version),
          fails('changed'),
        );
        expect(hub.count('submit'), 0);
        catalog.complete(hub.catalog);
        await t.pump();
        expect(session.current, isNull);
        await session.open(hub.rows.first);
        expect(session.current, isNull);
      },
    );
  }

  testWidgets('revoking a directory invalidates its in-flight selection', (
    t,
  ) async {
    hub.status['connections'] = grants('workspace-a');
    await desk.run(t);
    final reading = Completer<Json>();
    hub.handle = (r) => r.key == 'binding-b' ? reading.future : null;
    final opening = desk.session.open(hub.rows[1]);
    hub.status['connections'] = grants('workspace-b');
    hub.emit('connections.changed', object(hub.status['connections']));
    await t.pump();
    reading.complete({'session': hub.snapshots['binding-b']});
    await opening;
    expect(desk.session.current, isNull);
    expect(desk.session.selecting, isFalse);
    expect(desk.session.subscriptions.owns('binding-b'), isFalse);
  });

  testWidgets(
    'temporary row is resolved only by the same instance and confirmed handle',
    (t) async {
      hub.rows.first
        ..remove('nativeHandle')
        ..['ephemeral'] = true;
      await desk.run(t);
      final original = desk.session.activeTarget!;
      desk.edit('尚未持久化');
      expect(desk.session.localKeyFor(hub.rows.first), desk.session.scope);
      await desk.session.open(hub.rows[1]);
      final row = desk.directory.rowFor(original);
      expect(row, isNotNull);
      await desk.session.open(row!, expected: original);
      expect(desk.session.editor!.text, '尚未持久化');
      await desk.records.flush();
      desk.dispose();
      desk = Desk(hub, store);
      await desk.run(t, open: false);
      expect(desk.session.editor!.text, '尚未持久化');
      await desk.session.open(hub.rows[1]);
      hub.status['instance'] = 'instance-b';
      expect(desk.directory.rowFor(original), isNull);
      hub.status['instance'] = 'instance-a';
      hub.snapshots['binding-a']!['nativeHandle'] = 'replaced';
      await desk.session.open(row, expected: original);
      expect(desk.session.current, isNull);
      expect(hub.count('submit'), 0);
    },
  );

  testWidgets(
    'stale binding is forgotten and a second selection binds the fresh row once',
    (t) async {
      await desk.run(t);
      final stale = hub.rows[1];
      var reads = 0;
      final revised = {
        ...hub.catalog,
        'sessions': [
          hub.rows.first,
          {...stale}
            ..remove('boundKey')
            ..remove('sessionId'),
        ],
      };
      hub.handle = (r) {
        if (r.key == 'binding-b' && r.action == 'snapshot' && reads++ == 0) {
          throw const ClientFailure('stale_binding');
        }
        if (r.endpoint == Endpoint.catalog) return revised;
        if (r.endpoint == Endpoint.bind)
          return {'session': hub.snapshots['binding-b']};
        return null;
      };
      await desk.session.open(stale);
      await t.pump();
      expect(desk.session.current, isNull);
      final fresh = desk.directory.sessions.last;
      expect(fresh['boundKey'], isNull);
      expect(hub.requests.where((r) => r.endpoint == Endpoint.bind), isEmpty);
      await desk.session.open(fresh);
      expect(desk.session.current!.key, 'binding-b');
      expect(
        hub.requests.where((r) => r.endpoint == Endpoint.bind),
        hasLength(1),
      );
    },
  );
}
