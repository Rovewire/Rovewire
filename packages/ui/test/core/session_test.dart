import 'dart:async';
import 'dart:convert';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/directory.dart';
import 'package:rovewire_ui/src/core/drafts.dart';
import 'package:rovewire_ui/src/core/identity.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/core/pending.dart';
import 'package:rovewire_ui/src/core/refresh.dart';
import 'package:rovewire_ui/src/core/session.dart';
import 'package:rovewire_ui/src/core/storage.dart';
import '../support/hub.dart';

class Desk {
  Desk(this.hub, this.store) {
    records = LocalRecords(store);
    directory = DirectoryController(ClientApi(hub));
    session = SessionController(
      directory,
      EditorRecords(records),
      WriteJournal(records),
    );
  }
  final Hub hub;
  final MemoryStore store;
  late final LocalRecords records;
  late final DirectoryController directory;
  late final SessionController session;
  void dispose() {
    session.dispose();
    session.editors.dispose();
    directory.dispose();
    records.dispose();
  }

  Future<void> run(WidgetTester t, {bool open = true}) async {
    await directory.connect();
    await t.pump();
    expect(directory.online, true);
    if (open) await session.open(hub.rows.first);
    await t.pump();
    expect(session.online, true);
  }

  void edit(String text) =>
      session.editors.edit(session.editor!, text, text.length);
  Future<Json> send() => session.action('submit', {
    'mode': 'start',
    'text': session.editor!.text,
    'files': [],
  }, version: session.selection);
}

Matcher fails(String code) =>
    throwsA(isA<ClientFailure>().having((e) => e.code, 'code', code));
void main() {
  late Hub hub;
  late Desk desk;
  late SessionController s;
  late MemoryStore store;
  setUp(() {
    hub = Hub();
    store = MemoryStore();
    desk = Desk(hub, store);
    s = desk.session;
  });
  tearDown(() => desk.dispose());
  const tag = '11111111-2222-4333-8444-555555555555';
  const rotated = 'aaaa1111-2222-4333-8444-555555555555';

  testWidgets(
    'local stream reuses its own rows and applies every draft and final correction',
    (t) async {
      final full = hub.snapshots['binding-a']!
        ..addAll({
          'rowsTag': tag,
          'rowsScope': 'local',
          'cut': '9',
          'rows': [
            {'cursor': '9', 'text': 'before'},
          ],
        });
      await desk.run(t);
      final original = s.current!.value['rows'];
      var sequence = s.current!.generation;
      hub.handle = (r) {
        if (r.action != 'snapshot') return null;
        expect(r.query, {'rowsTag': tag});
        return {
          'session': {
            ...full,
            'generation': ++sequence,
            'rowsUnchanged': true,
            'drafts': [
              {'kind': 'text', 'text': '文$sequence'},
            ],
          }..remove('rows'),
        };
      };
      for (var i = 0; i < 40; i++) {
        await s.sync();
        expect(s.current!.value['rows'], same(original));
        expect(
          objects(s.current!.value['drafts']).single['text'],
          '文$sequence',
        );
      }
      final current = s.current!;
      expect(
        current.refresh({...full, 'generation': sequence - 1}),
        same(current),
      );
      expect(
        () => current.refresh(
          {...current.value, 'rowsUnchanged': true}
            ..remove('rows')
            ..remove('rowsScope'),
        ),
        fails('missing_window'),
      );
      hub.handle = (r) => r.action == 'snapshot'
          ? {
              'session':
                  {
                      ...full,
                      'generation': ++sequence,
                      'rows': [
                        {'cursor': '9', 'text': 'corrected'},
                      ],
                    }
                    ..remove('rowsTag')
                    ..remove('rowsScope'),
            }
          : null;
      await s.sync();
      expect(objects(s.current!.value['rows']).single['text'], 'corrected');
      expect(s.current!.rowsTag, isEmpty);
    },
  );

  Json remoteWindow() {
    const peer = {
      'deviceId': 'peer',
      'agentId': 'pi',
      'shareId': 'share',
      'deviceInstance': 'service-b',
    };
    object(object(hub.status['agents'])['pi']).addAll({
      ...peer,
      'shares': [
        {'workspaceId': 'workspace-a', 'shareId': 'share'},
      ],
    });
    hub.status['lan'] = {
      'peer': {
        'id': 'peer',
        'role': 'controller',
        'state': 'connected',
        'workspaces': [
          {'id': 'share'},
        ],
      },
    };
    objects(hub.catalog['workspaces']).first.addAll(peer);
    for (final row in hub.rows) {
      row.addAll(peer);
    }
    return hub.snapshots['binding-a']!..addAll({
      ...peer,
      'rowsTag': tag,
      'cut': '52',
      'hasMore': true,
      'next': '3',
      'rows': [
        {'cursor': '52', 'kind': 'user', 'text': '检查最后一条消息'},
      ],
    });
  }

  testWidgets(
    'unchanged remote history keeps the expanded page and accepts only new live fields',
    (t) async {
      final full = remoteWindow();
      await desk.run(t);
      hub.handle = (r) => r.action == 'history'
          ? {
              'rows': [
                {'cursor': '2', 'kind': 'assistant', 'text': '此前的内容'},
              ],
              'cut': '52',
              'hasMore': false,
            }
          : null;
      await s.older();
      final loaded = s.current!.value['rows'];
      expect(loaded, hasLength(2));
      var notice = 0;
      s.addListener(() => notice++);
      var n = 0;
      hub.handle = (r) {
        if (r.action != 'snapshot') return null;
        expect(r.query, {'rowsTag': tag});
        return {
          'session': {
            ...full,
            'generation': ++n + 2,
            'rowsUnchanged': true,
            'drafts': [
              {'text': '实时回答'},
            ],
            'pending': [
              {'interaction_id': 'approval'},
            ],
          }..remove('rows'),
        };
      };
      for (var i = 0; i < 24; i++) {
        await s.sync();
        expect(s.current!.value['rows'], same(loaded));
        expect(s.current!.value['hasMore'], false);
        expect(s.current!.value['expandedHistory'], true);
        expect(s.current!.value['rowsUnchanged'], isNull);
        expect(objects(s.current!.value['drafts']).single['text'], '实时回答');
        expect(
          objects(s.current!.value['pending']).single['interaction_id'],
          'approval',
        );
      }
      expect(notice, 1);
      expect(n, 24);
      expect(hub.count('submit'), 0);
      expect(store.data.values.join(), isNot(contains('此前的内容')));
      expect(store.data.values.join(), isNot(contains(tag)));
    },
  );

  test('only draft and cursor changes can skip rebuilding the controls', () {
    final previous = SessionSnapshot({
      ...hub.snapshots['binding-a']!,
      'running': true,
      'live': {'epoch': 'turn-a', 'after': '1'},
      'drafts': [
        {'kind': 'text', 'text': '一'},
      ],
    });
    SessionSnapshot next([Json changes = const {}]) => previous.refresh({
      ...previous.value,
      'generation': previous.generation + 1,
      'live': {'epoch': 'turn-a', 'after': '2'},
      'drafts': [
        {'kind': 'text', 'text': '一二'},
      ],
      ...changes,
    });
    expect(next().onlyDraftsChanged(previous), isTrue);
    for (final changes in <Json>[
      {'mode': 'read'},
      {'running': false},
      {
        'permissions': {'current': 'ask'},
      },
      {
        'summary': {'count': 1},
      },
      {'activeAttemptId': 'another-attempt'},
      {
        'live': {'epoch': 'turn-b', 'after': '2'},
      },
      {
        'live': {'epoch': 'turn-a', 'after': '2', 'extra': true},
      },
      {
        'liveTools': [
          {'callId': 'test', 'status': 'running'},
        ],
      },
      {
        'rows': [
          {'cursor': '1', 'text': '修订'},
        ],
      },
      {'futureField': true},
    ]) {
      expect(
        next(changes).onlyDraftsChanged(previous),
        isFalse,
        reason: changes.keys.first,
      );
    }
  });

  testWidgets('missing remote window recovers with one read and no write', (
    t,
  ) async {
    final full = remoteWindow();
    await desk.run(t);
    final queries = <Map<String, String>>[];
    hub.handle = (r) {
      if (r.action != 'snapshot') return null;
      queries.add(r.query);
      if (queries.length == 1) {
        return {
          'session': {
            ...full,
            'generation': 2,
            'rowsTag': rotated,
            'rowsUnchanged': true,
          }..remove('rows'),
        };
      }
      return {
        'session': {
          ...full,
          'generation': 2,
          'rowsTag': rotated,
          'rows': [
            {'kind': 'user', 'cursor': '52', 'text': '修订后的内容'},
          ],
        },
      };
    };
    await s.sync();
    expect(queries, [
      {'rowsTag': tag},
      {},
    ]);
    expect(objects(s.current!.value['rows']).single['text'], '修订后的内容');
    expect(hub.count('submit'), 0);
  });

  test(
    'omitted history never crosses a grant, process, view, cursor or local binding',
    () {
      final base = remoteWindow();
      final snapshot = SessionSnapshot(base);
      for (final changes in [
        {'mode': 'read'},
        {'epoch': '2'},
        {'deviceInstance': 'new'},
        {'viewId': 'next'},
        {'cut': '53'},
        {'shareId': 'other'},
        {'deviceId': 'new'},
        {'hostRef': 'other'},
        {'sessionId': 'next'},
        {'rowsTag': rotated},
      ]) {
        final fresh = {...base, ...changes, 'rowsUnchanged': true}
          ..remove('rows');
        expect(() => snapshot.refresh(fresh), throwsA(isA<ClientFailure>()));
      }
      expect(SessionSnapshot({...base}..remove('deviceId')).rowsTag, isEmpty);
    },
  );

  test('a restarted peer cannot reuse history under the previous process', () {
    final base = remoteWindow();
    final active = SessionSnapshot({...base, 'generation': 20}).prepend({
      'cut': '52',
      'rows': [
        {'kind': 'user', 'cursor': '1', 'text': 'previous'},
      ],
      'hasMore': false,
    });
    final originalKey = active.target.localKey(hub.status);
    expect(active.target.trustedBy(hub.status), isTrue);
    object(object(hub.status['agents'])['pi'])['deviceInstance'] = 'fresh';
    final other = {...base, 'deviceInstance': 'fresh', 'rowsTag': rotated};
    final replacement = SessionTarget(other);
    expect(replacement.trustedBy(hub.status), isTrue);
    expect(replacement.localKey(hub.status), originalKey);
    expect(active.target.pointer.containsKey('deviceInstance'), isFalse);
    expect(active.target.trustedBy(hub.status), isFalse);
    expect(active.target.sameBinding(other), isFalse);
    expect(active.sameView(other), isFalse);
    for (final generation in [1, 20, 21]) {
      expect(
        () => active.refresh({...other, 'generation': generation}),
        fails('changed'),
      );
    }
    expect(
      () => active.refresh({...base}..remove('deviceInstance')),
      fails('changed'),
    );
  });

  testWidgets('a pending history read cannot land on a restarted peer', (
    t,
  ) async {
    final full = remoteWindow();
    await desk.run(t);
    final reply = Completer<Json>();
    hub.handle = (r) {
      if (r.action == 'history') return reply.future;
      if (r.action == 'snapshot') {
        return {
          'session': {...full, 'deviceInstance': 'fresh', 'rowsTag': rotated},
        };
      }
      return null;
    };
    final read = s.older();
    await t.pump();
    expect(s.loadingOlder, isTrue);
    await s.sync();
    reply.complete({
      'cut': '52',
      'rows': [
        {'cursor': '2', 'kind': 'user', 'text': 'stale'},
      ],
      'hasMore': false,
    });
    await read;
    await t.pump();
    expect(s.current, isNull);
    expect(hub.count('submit'), 0);
    expect(t.takeException(), isNull);
  });

  testWidgets('large imports advance by reads without reopening the binding', (
    t,
  ) async {
    await desk.directory.connect();
    await t.pump();
    var pages = 0;
    final seen = <String>[];
    s.historyProgress.addListener(() {
      final cursor = s.historyProgress.value;
      if (cursor != null) seen.add(cursor);
    });
    hub.handle = (r) {
      if (r.action == 'snapshot' && ++pages <= 244) {
        throw ClientFailure(
          'backpressure',
          details: {'historyProgress': '${pages * 8192}'},
        );
      }
      return null;
    };
    await s.open(hub.rows.first);
    await t.pump();
    expect(seen.length, 244);
    expect(seen.last, '1998848');
    expect(s.historyProgress.value, isNull);
    expect(s.current?.key, 'binding-a');
    expect(hub.requests.where((r) => r.endpoint == Endpoint.bind), isEmpty);
  });
  testWidgets('stalled imports stop and do not publish a prefix', (t) async {
    await desk.directory.connect();
    await t.pump();
    var reads = 0;
    hub.handle = (r) {
      if (r.action == 'snapshot' && ++reads <= 3) {
        throw const ClientFailure(
          'backpressure',
          details: {'historyProgress': '8192'},
        );
      }
      return null;
    };
    await s.open(hub.rows.first);
    expect(reads, 2);
    expect(s.selecting, false);
    expect(s.current, isNull);
    expect(s.message, isNotNull);
  });
  testWidgets('switch away from a blocked import ignores late progress', (
    t,
  ) async {
    await desk.directory.connect();
    await t.pump();
    var reads = 0;
    final next = Completer<Json>();
    hub.handle = (r) {
      if (r.action == 'snapshot' && r.key == 'binding-a') {
        if (++reads == 1)
          throw const ClientFailure(
            'backpressure',
            details: {'historyProgress': '8192'},
          );
        return next.future;
      }
      return null;
    };
    final opening = s.open(hub.rows.first);
    await t.pump();
    expect(s.historyProgress.value, '8192');
    await s.open(hub.rows.last);
    next.completeError(
      const ClientFailure(
        'backpressure',
        details: {'historyProgress': '16384'},
      ),
    );
    await opening;
    await t.pump();
    expect(reads, 2);
    expect(s.historyProgress.value, isNull);
    expect(s.current?.key, 'binding-b');
    expect(s.message, isNull);
  });
  testWidgets(
    'registration read begins before paint and coalesces live hints',
    (t) async {
      await desk.directory.connect();
      await t.pump();
      expect(desk.directory.online, isTrue);
      expect(s.current, isNull);
      final readback = Completer<Json>();
      var reads = 0, changes = 0;
      hub.handle = (r) {
        if (r.action == 'snapshot' && ++reads == 2) return readback.future;
        return null;
      };
      await s.open(hub.rows.first);
      expect(reads, 2);
      expect(s.online, isTrue);
      s.addListener(() => changes++);
      for (var i = 0; i < 10; i++) {
        hub.emit('changed', {'binding_id': s.current!.key});
      }
      await t.pump();
      expect(reads, 2);
      readback.complete({
        'session': jsonDecode(jsonEncode(hub.snapshots['binding-a'])),
      });
      await t.pump();
      await t.pump();
      expect(reads, 3);
      expect(changes, 0);
    },
  );
  testWidgets(
    'local edits survive switch, restart and clear without transport writes',
    (t) async {
      await desk.run(t);
      const message = '输入法🙂\n保留末尾空格  ';
      desk.edit(message);
      s.editors.remember(s.editor!, 241.5, false);
      await s.open(hub.rows[1]);
      expect(s.editor!.text, isEmpty);
      desk.edit('第二个窗口');
      await s.open(hub.rows.first);
      expect(s.editor!.text, message);
      await s.editors.flush();
      await desk.records.flush();
      desk.dispose();
      desk = Desk(hub, store);
      s = desk.session;
      await desk.run(t, open: false);
      expect(s.editor!.text, message);
      expect(s.editor!.cursor, message.length);
      expect(s.editor!.offset, 241.5);
      expect(s.editor!.follow, false);
      desk.edit('');
      await s.editors.flush();
      final newRecord = await EditorRecords(s.records).open(s.scope!);
      expect(newRecord.text, isEmpty);
      expect(hub.count('submit'), 0);
      expect(hub.requests.where((r) => r.endpoint == Endpoint.bind), isEmpty);
    },
  );
  testWidgets(
    'return to a verified local binding overlaps reads without publishing early',
    (t) async {
      await desk.run(t);
      desk.edit('草稿 A');
      await s.open(hub.rows[1]);
      await t.pump();
      final first = Completer<Json>();
      final watch = Completer<Json>();
      var reads = 0, watches = 0;
      hub.handle = (r) {
        if (r.key == 'binding-a' && r.action == 'snapshot') {
          reads++;
          if (reads == 1) return first.future;
        }
        if (r.endpoint == Endpoint.subscribe && r.body['visible'] == true) {
          watches++;
          return watch.future;
        }
        return null;
      };
      final opening = s.open(hub.rows.first);
      await t.pump();
      expect(reads, 1);
      expect(
        watches,
        1,
        reason: 'a validated return must not wait for the read',
      );
      expect(s.current, isNull);
      expect(s.editor, isNull);
      first.complete({'session': hub.snapshots['binding-a']});
      await t.pump();
      expect(s.writable, isFalse);
      expect(s.current, isNull);
      expect(reads, 1, reason: 'the verification read follows subscription');
      hub.snapshots['binding-a'] = {
        ...hub.snapshots['binding-a']!,
        'title': '订阅间隙的更新',
      };
      watch.complete({'status': 'ok'});
      await opening;
      await t.pump();
      expect(reads, 2);
      expect(watches, 1);
      expect(s.current!.title, '订阅间隙的更新');
      expect(s.editor!.text, '草稿 A');
    },
  );
  testWidgets(
    'a failed return read withdraws its subscription and never exposes a draft',
    (t) async {
      await desk.run(t);
      desk.edit('草稿 A');
      await s.open(hub.rows[1]);
      await t.pump();
      final read = Completer<Json>();
      hub.handle = (r) => r.key == 'binding-a' ? read.future : null;
      final opening = s.open(hub.rows.first);
      await t.pump();
      expect(s.subscriptions.owns('binding-a'), isTrue);
      expect(s.online, isFalse);
      read.completeError(const ClientFailure('grant_denied'));
      await opening;
      await t.pump();
      expect(s.current, isNull);
      expect(s.editor, isNull);
      expect(s.subscriptions.owns('binding-a'), isFalse);
      expect(hub.requests.last.body, {
        'binding_id': 'binding-a',
        'visible': false,
      });
    },
  );
  testWidgets(
    'an older read cannot overwrite a newer selection or register its stream',
    (t) async {
      await desk.run(t);
      final read = Completer<Json>();
      hub.handle = (r) => r.key == 'binding-b' ? read.future : null;
      final pending = s.open(hub.rows[1]);
      await s.open(hub.rows.first);
      desk.edit('仍在第一轮');
      read.complete({'session': hub.snapshots['binding-b']});
      await pending;
      expect(s.current!.key, 'binding-a');
      expect(s.editor!.text, '仍在第一轮');
      expect(
        hub.requests.where(
          (r) =>
              r.endpoint == Endpoint.subscribe &&
              r.body['binding_id'] == 'binding-b',
        ),
        isEmpty,
      );
      s.leave();
      await t.pump();
      expect(hub.requests.last.body, {
        'binding_id': 'binding-a',
        'visible': false,
      });
    },
  );
  testWidgets(
    'invalidation drops the snapshot but remembers which run lost its connection',
    (t) async {
      hub.snapshots['binding-a']!['running'] = true;
      await desk.run(t);
      expect(s.current!.running, isTrue);
      desk.directory.onInvalidated!();
      expect(s.current, isNull);
      expect(s.disconnectedRun, 'binding-a');
      s.leave();
      expect(s.disconnectedRun, isNull);
    },
  );

  for (final scenario in [
    'restart',
    'app restart',
    'replaced',
    'revoked',
    'different native history',
    'ambiguous installation',
    'stale reply',
  ]) {
    testWidgets('local registration changes on $scenario', (t) async {
      final installation = <String, dynamic>{
        'id': 'pi-original',
        'agent': 'pi',
        'selected': true,
        'enabled': true,
        'connected': true,
      };
      final managed = [installation];
      hub.status['connections'] = {
        'installations': managed,
        'directories': [
          {'id': 'workspace-a'},
        ],
      };
      await desk.run(t);
      desk.edit('已确认工作区的草稿');
      await s.editors.flush();
      final original = s.current!.target;
      final scope = s.scope;
      final restart = scenario == 'app restart';
      if (restart) {
        desk.dispose();
        desk = Desk(hub, store);
        s = desk.session;
        hub.status['instance'] = 'after-launch';
      } else {
        hub.status['gateway'] = {'state': 'starting'};
        hub.emit('status.changed', hub.status);
        await t.pump();
        expect(s.current, isNull);
        expect(s.editor, isNull);
      }
      if (scenario == 'replaced') installation['id'] = 'other';
      if (scenario == 'revoked')
        hub.status['connections']['directories'] = <Json>[];
      if (scenario == 'ambiguous installation') {
        managed.add({...installation, 'id': 'dual'});
      }
      hub.status['gateway'] = {'state': 'ready'};
      hub.status['agents']['pi']['hostRef'] = 'after';
      hub.catalog['hosts']['pi']['hostRef'] = 'after';
      hub.catalog['workspaces'][0]['hostRef'] = 'after';
      for (final item in hub.rows) {
        item['hostRef'] = 'after';
      }
      final row = hub.rows.first;
      row.remove('boundKey');
      row.remove('sessionId');
      if (scenario == 'different native history') row['nativeHandle'] = 'new';
      hub.handle = (r) {
        if (r.endpoint != Endpoint.bind) return null;
        final rebound = hub.snapshots['rebound'] = <String, dynamic>{
          ...hub.snapshots['binding-a']!,
          'hostRef': scenario == 'stale reply' ? original.hostRef : 'after',
          'key': 'rebound',
          'bindingId': 'rebound',
          'sessionId': 'session-after',
        };
        return {'session': rebound};
      };
      if (restart) {
        await desk.directory.connect();
      } else {
        hub.emit('status.changed', hub.status);
      }
      await t.pump();
      final restored = restart || scenario == 'restart';
      if (restored) {
        final request = hub.requests.singleWhere(
          (r) => r.endpoint == Endpoint.bind,
        );
        expect(request.body['nativeHandle'], original.handle);
        expect(request.body['workspaceId'], original.workspaceId);
        expect(s.current?.target.hostRef, 'after', reason: s.message);
        expect(s.current?.target.key, 'rebound');
        expect(original.trustedBy(hub.status), isFalse);
        expect(s.scope, scope);
        expect(s.editor?.text, '已确认工作区的草稿');
      } else {
        expect(s.current, isNull);
        expect(s.editor, isNull);
      }
      expect(
        hub.requests.where((r) => r.endpoint == Endpoint.bind),
        hasLength(restored || scenario == 'stale reply' ? 1 : 0),
      );
      expect(hub.count('submit'), 0);
    });
  }

  for (final outcome in ['same', 'replaced', 'revoked', 'leave']) {
    testWidgets(
      'gateway recovery rechecks the saved installation and grants: $outcome',
      (t) async {
        final installation = <String, dynamic>{
          'id': 'pi-original',
          'agent': 'pi',
          'selected': true,
          'enabled': true,
          'connected': true,
        };
        hub.status['connections'] = {
          'installations': [installation],
        };
        await desk.run(t);
        desk.edit('留在原会话的草稿');
        final agents = hub.status['agents'];
        final catalog = hub.fixture['catalog'];
        hub.status['agents'] = <String, dynamic>{};
        hub.fixture['catalog'] = {
          'hosts': <String, dynamic>{},
          'sessions': [],
          'workspaces': [],
        };
        installation.addAll({'restoring': true, 'connected': false});
        hub.emit('status.changed', hub.status);
        await t.pump();
        expect(s.current, isNull);
        expect(s.editor, isNull);
        expect(s.message, isNull);
        if (outcome == 'leave') s.leave();
        if (outcome == 'replaced') installation['id'] = 'pi-replacement';
        installation.remove('restoring');
        if (outcome != 'revoked') {
          installation['connected'] = true;
          hub.status['agents'] = agents;
          hub.fixture['catalog'] = catalog;
        }
        hub.emit('status.changed', hub.status);
        await t.pump();
        if (outcome == 'same') {
          expect(s.current?.target.key, 'binding-a');
          expect(s.editor?.text, '留在原会话的草稿');
        } else {
          expect(s.current, isNull);
          expect(s.editor, isNull);
        }
        expect(hub.count('submit'), 0);
        expect(hub.requests.where((r) => r.endpoint == Endpoint.bind), isEmpty);
      },
    );
  }
  testWidgets(
    'a disconnected host loses read and edit immediately; reconnect rechecks the catalog',
    (t) async {
      await desk.run(t);
      desk.edit('未发送');
      final agent = object(object(hub.status['agents'])['pi']);
      agent['connected'] = false;
      hub.emit('status.changed', hub.status);
      await t.pump();
      expect(s.current, isNull);
      expect(s.editor, isNull);
      expect(hub.count('submit'), 0);
      agent['connected'] = true;
      await desk.directory.connect();
      await t.pump();
      expect(s.editor!.text, '未发送');
    },
  );
  testWidgets(
    'read-only, occupied, stale form, foreign attachment and wrong queue are fenced locally',
    (t) async {
      hub.rows.first['mode'] = 'read';
      final item = hub.snapshots['binding-a']!;
      item['mode'] = 'read';
      await desk.run(t);
      desk.edit('待发送');
      await expectLater(desk.send(), fails('grant_denied'));
      hub.rows.first['mode'] = 'continue';
      item['mode'] = 'continue';
      item['occupancy'] = 'external_locked';
      await s.open(hub.rows.first, restore: true);
      await expectLater(desk.send(), fails('grant_denied'));
      item['occupancy'] = 'detached_idle';
      await s.sync();
      await expectLater(
        s.action(
          'respond',
          object(hub.fixture['answer']),
          version: s.selection,
        ),
        fails('stale_revision'),
      );
      await expectLater(
        s.action('submit', {
          ...object(hub.fixture['send']),
          'files': ['foreign'],
        }, version: s.selection),
        fails('invalid_request'),
      );
      item['queue'] = [
        {'queue_id': 'q'},
      ];
      item['queueRevision'] = '3';
      await s.sync();
      await expectLater(desk.send(), fails('stale_revision'));
      expect(hub.count('submit') + hub.count('respond'), 0);
      expect(s.editor!.text, '待发送');
    },
  );
  for (final change in [
    'requested',
    'different',
    'second switch',
    'epoch',
    'view',
    'read only',
    'unconfirmed',
    'wrong receipt',
    'only admitted',
    'locked',
  ]) {
    testWidgets('permission refresh before acknowledgement: $change', (
      t,
    ) async {
      const key = 'binding-a';
      final first = hub.snapshots[key]!..['permissions'] = {'current': 'ask'};
      await desk.run(t);
      final confirmed = {
        ...first,
        'generation': 2,
        'permissions': {'current': 'full'},
      };
      hub.handle = (r) async {
        if (r.action != 'permissions') return null;
        if (change == 'second switch') {
          hub.snapshots[key] = {
            ...first,
            'generation': 2,
            'permissions': {'current': 'alternate'},
          };
          await s.sync();
        }
        hub.snapshots[key] = {
          ...confirmed,
          'generation': 3,
          'title': 'Updated by subscription',
          if (change == 'different') 'permissions': {'current': 'limited'},
          if (change == 'epoch') 'epoch': '2',
          if (change == 'view') 'viewId': 'view-b',
          if (change == 'read only') 'mode': 'read',
          if (change == 'locked') 'occupancy': 'external_locked',
        };
        await s.sync();
        expect(s.current!.generation, 3);
        return {
          ...hub.accepted(r),
          'snapshot': change == 'unconfirmed' ? first : confirmed,
          'result': {
            'receipt': {
              'receipt_id': change == 'wrong receipt'
                  ? rotated
                  : r.body['requestId'],
              'state': change == 'only admitted' ? 'accepted' : 'completed',
              'effect': change == 'only admitted' ? 'admitted' : 'applied',
            },
          },
        };
      };
      final write = s.action('permissions', {
        'action': 'select',
        'id': 'full',
        'scope': 'session',
        'confirm': true,
      }, version: s.selection);
      if (change == 'requested') {
        await write;
        expect(s.pending, false);
        expect(s.current!.title, 'Updated by subscription');
      } else {
        await expectLater(write, fails('outcome_unknown'));
        expect(s.pending, true);
      }
      expect(hub.count('permissions'), 1);
    });
  }

  testWidgets(
    'lost acknowledgement outlives restart, only the original identifier is checked',
    (t) async {
      await desk.run(t);
      desk.edit('不要重复发送');
      hub.handle = (r) {
        if (r.action == 'submit')
          throw const ClientFailure('outcome_unknown', unknown: true);
        if (r.action == 'lookup')
          return {
            'lookup': {'found': false},
            'snapshot': hub.snapshots[r.key],
          };
        return null;
      };
      await expectLater(desk.send(), fails('outcome_unknown'));
      final id = hub.requests
          .singleWhere((r) => r.action == 'submit')
          .body['requestId'];
      expect(s.pending, true);
      await expectLater(desk.send(), fails('outcome_unknown'));
      expect(
        store.data.entries
            .singleWhere((v) => v.key.startsWith('pending-'))
            .value,
        isNot(contains('不要重复发送')),
      );
      await desk.records.flush();
      desk.dispose();
      desk = Desk(hub, store);
      s = desk.session;
      await desk.run(t, open: false);
      expect(s.pending, true);
      expect(s.editor!.text, '不要重复发送');
      hub.handle = (r) => r.action == 'lookup'
          ? {
              'snapshot': hub.snapshots[r.key],
              'lookup': {
                'found': true,
                'outcome': {
                  ...object(hub.fixture['receipt']),
                  'receipt_id': id,
                },
              },
            }
          : null;
      await s.reconcileWrite();
      expect(s.pending, false);
      expect(s.editor!.text, isEmpty);
      expect(hub.count('submit'), 1);
      expect(
        hub.requests
            .where((r) => r.action == 'lookup')
            .every((r) => r.body['requestId'] == id),
        true,
      );
    },
  );
  testWidgets(
    'aborted round and contradictory receipts preserve text; new edits survive late acknowledgement',
    (t) async {
      await desk.run(t);
      desk.edit('第一条');
      final ack = Completer<Json>();
      hub.handle = (r) => r.action == 'submit' ? ack.future : null;
      final sending = desk.send();
      await t.pump();
      expect(s.busy, true);
      desk.edit('新的输入');
      final req = hub.requests.lastWhere((r) => r.action == 'submit');
      ack.complete(hub.accepted(req));
      await sending;
      expect(s.editor!.text, '新的输入');
      hub.handle = (r) => r.action == 'submit'
          ? {...hub.accepted(r), 'requestId': 'wrong'}
          : null;
      await expectLater(desk.send(), fails('outcome_unknown'));
      expect(s.pending, true);
      expect(s.editor!.text, '新的输入');
    },
  );
  testWidgets(
    'disk failure before dispatch blocks writes; a definitive failure releases the lock',
    (t) async {
      await desk.run(t);
      desk.edit('可恢复的内容');
      store.fail = true;
      await expectLater(desk.send(), fails('storage'));
      expect(hub.count('submit'), 0);
      expect(desk.records.warning.value, isNotNull);
      store.fail = false;
      hub.handle = (r) {
        if (r.action == 'submit') throw const ClientFailure('stale_revision');
        return null;
      };
      await expectLater(desk.send(), fails('stale_revision'));
      expect(s.busy, false);
      expect(s.editor!.text, '可恢复的内容');
      hub.handle = null;
      await desk.send();
      expect(s.editor!.text, isEmpty);
      expect(hub.count('submit'), 2);
    },
  );
  testWidgets(
    'start between paints, combine same-frame hints and discard stale work',
    (t) async {
      final held = Completer<void>();
      var calls = 0;
      final queue = SnapshotRefresh(() async {
        if (++calls == 3) await held.future;
      });
      queue.request();
      expect(calls, 1);
      await t.idle();
      for (var n = 0; n < 300; n++) {
        queue.request();
      }
      expect(calls, 1);
      await t.pump(const Duration(milliseconds: 8));
      expect(calls, 2);
      t.binding.scheduleFrame();
      await t.pump(const Duration(milliseconds: 8));
      queue.request();
      expect(calls, 3);
      queue.request();
      await t.pump(const Duration(milliseconds: 8));
      expect(calls, 3);
      queue.reset();
      queue.request();
      expect(calls, 4);
      held.complete();
      await t.idle();
      queue.request();
      queue.visibility(false);
      await t.pump(const Duration(milliseconds: 8));
      expect(calls, 4);
      queue.visibility(true);
      expect(calls, 5);
      await t.idle();
      queue.reset();
    },
  );

  testWidgets(
    'a busy stream has one in-flight read plus one trailing read; a hidden view does no painting',
    (t) async {
      await desk.run(t);
      final first = hub.count('snapshot');
      void burst() {
        for (int i = 0; i < 200; i++) {
          hub.emit('changed', {
            'binding_id': i.isEven ? 'binding-a' : 'binding-b',
          });
        }
      }

      final held = Completer<Json>();
      hub.handle = (r) => r.action == 'snapshot' ? held.future : null;
      burst();
      await t.pump();
      await t.pump();
      burst();
      await t.pump();
      await t.pump();
      expect(hub.count('snapshot'), first + 1);
      hub.handle = null;
      held.complete({'session': hub.snapshots['binding-a']});
      await t.pump();
      await t.pump();
      expect(hub.count('snapshot'), first + 2);
      s.visibility(false);
      burst();
      await t.pump();
      await t.pump();
      expect(hub.count('snapshot'), first + 2);
      s.visibility(true);
      await t.pump();
      await t.pump();
      expect(hub.count('snapshot'), greaterThan(first + 2));
    },
  );
  testWidgets(
    'a newer generation alone rejects stale results without a visible update',
    (t) async {
      await desk.run(t);
      final original = s.current!;
      final generation = original.generation;
      var updates = 0;
      s.addListener(() => updates++);
      Future<void> receive(int number, [Json extra = const {}]) async {
        hub.snapshots[original.key] = {
          ...object(jsonDecode(jsonEncode(original.value))),
          'generation': number,
          ...extra,
        };
        await s.sync();
      }

      await receive(generation + 4);
      expect(s.current!.generation, generation + 4);
      expect(s.current!.value['generation'], generation + 4);
      expect(original.generation, generation);
      expect(s.current!.value['rows'], same(original.value['rows']));
      expect(updates, 0);
      await receive(generation + 3, {'title': '旧读取迟到'});
      expect(s.current!.title, original.title);
      expect(updates, 0);
      await receive(generation + 4, {'occupancy': 'external_locked'});
      expect(s.writable, isFalse);
      expect(updates, 1, reason: 'equal generation may carry a live update');
      await receive(generation + 5, {'occupancy': 'external_locked'});
      expect(updates, 1);
      await receive(generation + 6, {'title': '最新标题'});
      expect(s.current!.title, '最新标题');
      expect(updates, 2);
    },
  );
  test(
    'live-only snapshots reuse history but refresh grants and nested edits',
    () {
      final initial = SessionSnapshot({
        ...hub.snapshots['binding-a']!,
        'cut': '78',
        'next': '66',
        'rows': [
          {
            'cursor': '66',
            'text': '原始记录',
            'files': [
              {'name': '报告.md', 'thumbnail': null},
            ],
          },
        ],
      });
      Json copy() => object(jsonDecode(jsonEncode(initial.value)));
      expect(initial.refresh(copy()), same(initial));
      final data = copy()
        ..['generation'] = initial.generation + 1
        ..['capabilities'] = {
          'operations': {
            'resource.read': {'enabled': false},
          },
        }
        ..['occupancy'] = 'external_locked'
        ..['live'] = {'text': '新进度'};
      final live = initial.refresh(data);
      expect(live.value['rows'], same(initial.value['rows']));
      expect(live.writable, isFalse);
      expect(live.supports('resource.read'), isFalse);
      expect(live.value['live'], {'text': '新进度'});
      expect(live.generation, initial.generation + 1);
      expect(data['rows'], isNot(same(initial.value['rows'])));

      for (final replacement in [
        {'name': '报告.md', 'other': null},
        {'name': '更新.md', 'thumbnail': null},
        {
          'name': '报告.md',
          'thumbnail': {'width': 16},
        },
      ]) {
        final edited = copy();
        objects(edited['rows']).single['files'] = [replacement];
        final changed = initial.refresh(edited);
        expect(changed.value['rows'], same(edited['rows']));
      }
      for (final key in ['epoch', 'viewId', 'cut', 'next']) {
        final moved = copy()..[key] = '79';
        expect(initial.refresh(moved).value['rows'], same(moved['rows']));
      }
      final malformed = copy()..['rows'] = null;
      expect(() => initial.refresh(malformed), fails('invalid_response'));
    },
  );
  testWidgets(
    'a reopened tool-heavy turn reaches the prompt across pages without a second submit',
    (t) async {
      final all = <Json>[
        {'cursor': '1', 'kind': 'user', 'text': '复查当前文件'},
        for (int i = 2; i <= 115; i++)
          {
            'cursor': '$i',
            'kind': 'tool',
            'callId': 'read-$i',
            'name': 'read',
            'status': 'completed',
          },
        {'cursor': '116', 'kind': 'assistant', 'text': '复查完成'},
        {
          'cursor': '117',
          'kind': 'turn',
          'turnId': 'turn',
          'status': 'completed',
        },
      ];
      final original = hub.snapshots['binding-a']!;
      original.addAll({
        'cut': '117',
        'rows': all.sublist(67),
        'hasMore': true,
        'next': '68',
      });
      final requested = <String>[];
      hub.handle = (r) {
        if (r.action != 'history') return null;
        expect(r.key, 'binding-a');
        expect(r.query['through'], '117');
        requested.add(r.query['before']!);
        final end = int.parse(requested.last) - 1;
        final start = (end - 50).clamp(0, end);
        return {
          'cut': '117',
          'rows': all.sublist(start, end),
          'hasMore': start > 0,
          if (start > 0) 'next': '${start + 1}',
        };
      };
      await desk.run(t);
      await s.open(hub.rows[1]);
      await s.open(hub.rows.first);
      expect(
        objects(s.current!.value['rows']).any((r) => r['kind'] == 'user'),
        isFalse,
      );
      await s.older();
      await s.sync();
      await s.older();
      await s.sync();
      expect(requested, ['68', '18']);
      expect(s.current!.value['rows'], all);
      expect(s.current!.value['hasMore'], isFalse);
      expect(hub.count('submit'), 0);
    },
  );
  testWidgets(
    'seek across a huge journal, continue through a byte cut and close the gap',
    (t) async {
      const tail = 2005480;
      Json record(int i) => {
        'cursor': '$i',
        'kind': 'user',
        'messageId': 'u$i',
        'text': 'test',
      };
      hub.snapshots['binding-a'] = {
        ...hub.snapshots['binding-a']!,
        'cut': '$tail',
        'hasMore': true,
        'next': '${tail - 49}',
        'rows': [for (var i = tail - 49; i <= tail; i++) record(i)],
      };
      await desk.run(t);
      final requests = <int>[];
      hub.handle = (r) {
        if (r.action != 'history') return null;
        expect(r.query['through'], '$tail');
        final end = int.parse(r.query['before']!);
        requests.add(end);
        final first = end - (requests.length == 2 ? 1 : 50);
        return {
          'rows': [for (var i = first; i < end; i++) record(i)],
          'cut': '$tail',
          'hasMore': true,
          'next': '$first',
        };
      };
      await s.seekHistory('32');
      expect(requests, [57]);
      final early = objects(s.current!.value['rows']);
      expect(early[50]['kind'], 'historyGap');
      expect(early.first['cursor'], '7');
      expect(early.last['cursor'], '$tail');
      await s.continueHistory();
      expect(requests, [57, 107, 82]);
      expect(objects(s.current!.value['rows'])[74]['cursor'], '81');
      await s.sync();
      expect(objects(s.current!.value['rows'])[75]['kind'], 'historyGap');
      await s.open(hub.rows.last);
      await s.open(hub.rows.first);
      await s.seekHistory('${tail - 137}');
      await s.continueHistory();
      await s.continueHistory();
      final filled = objects(s.current!.value['rows']);
      expect(filled.any((r) => r['kind'] == 'historyGap'), isFalse);
      expect(filled.map((r) => r['cursor']), [
        for (var i = tail - 162; i <= tail; i++) '$i',
      ]);
    },
  );
  test(
    'history keeps large decimal cursors and discards old scope rows on view change',
    () {
      final base = SessionSnapshot({
        ...hub.snapshots['binding-a']!,
        'hasMore': true,
        'cut': '9007199254740995',
        'next': '9007199254740994',
        'rows': [
          {'cursor': '9007199254740994'},
        ],
      });
      Json page(String cursor) => {
        'cut': base.value['cut'],
        'hasMore': false,
        'rows': [
          {'cursor': cursor},
        ],
      };
      expect(
        () => base.prepend(page('9007199254740994')),
        fails('stale_cursor'),
      );
      final expanded = base.prepend(page('9007199254740993'));
      expect(objects(expanded.refresh(base.value).value['rows']), hasLength(2));
      final repeated = expanded.refresh(
        object(jsonDecode(jsonEncode(base.value))),
      );
      expect(repeated.value['rows'], same(expanded.value['rows']));
      final edited = expanded.refresh({
        ...base.value,
        'rows': [
          {'cursor': '9007199254740994', 'text': '校正过的记录'},
        ],
      });
      expect(objects(edited.value['rows']).last['text'], '校正过的记录');
      expect(objects(edited.value['rows']).first['cursor'], '9007199254740993');
      expect(
        objects(
          expanded.refresh({...base.value, 'viewId': 'moved'}).value['rows'],
        ),
        hasLength(1),
      );
      expect(
        () => expanded.refresh({...base.value, 'hostRef': 'changed'}),
        fails('changed'),
      );
    },
  );
  test(
    'wrong identifiers, contradictory feedback and two-channel errors cannot finalize a write',
    () {
      final receipt = object(hub.fixture['receipt']);
      final id = string(receipt['receipt_id']);
      expect(
        classifyReceipt(id, {'found': true, 'receipt': receipt}),
        Outcome.accepted,
      );
      expect(
        classifyReceipt(id, {
          'found': true,
          'outcome': receipt,
          'receipt': {...receipt, 'effect': 'unknown'},
        }),
        Outcome.unresolved,
      );
      expect(
        classifyReceipt('foreign', {'found': true, 'receipt': receipt}),
        Outcome.unresolved,
      );
      expect(
        classifyReceipt(id, {
          'found': true,
          'outcome': receipt,
          'error': {'effect': 'none'},
        }),
        Outcome.unresolved,
      );
    },
  );
}
