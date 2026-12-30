import 'dart:async';

import 'package:flutter/services.dart';
import 'package:flutter/widgets.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/local_agents.dart';
import 'package:rovewire_ui/rovewire_ui.dart';
import 'package:rovewire_ui/src/core/directory.dart';
import 'package:rovewire_ui/src/core/identity.dart';

import '../support/hub.dart';

/// Service-shaped responses. Each host can cap the requested limit and issues
/// its own opaque cursors. A catalog change may leave the first page untouched.
class _Catalog {
  _Catalog(this.hub) {
    add('pi');
    hub.handle = (r) => r.endpoint == Endpoint.catalog ? read(r) : null;
  }
  final Hub hub;
  final rows = <String, List<Json>>{};
  final spaces = <String, Json>{};
  final generations = <String, int>{};
  int cap = 50;

  void add(String host, [int count = 120]) {
    final ref = host == 'pi' ? 'host-local' : 'ref-$host';
    final base = {'host': host, 'hostRef': ref, 'workspaceId': 'workspace-a'};
    object(hub.status['agents'])[host] = <String, dynamic>{
      ...base,
      'connected': true,
    };
    spaces[host] = {...objects(hub.catalog['workspaces']).first, ...base};
    generations[host] = 1;
    rows[host] = [
      for (var i = 1; i <= count; i++)
        if (host == 'pi' && i == 70)
          hub.rows.first
        else if (host == 'pi' && i == 1)
          hub.rows.last
        else
          {
            ...base,
            'nativeHandle': '$host-$i',
            'mode': 'continue',
            'title': '历史记录 $host-$i',
          },
    ];
  }

  List<ClientRequest> get reads =>
      hub.requests.where((r) => r.endpoint == Endpoint.catalog).toList();

  String cursor(String host, int offset) =>
      '${generations[host]}/$host+$offset';

  Json read(ClientRequest r) {
    final selected = r.query['host'], page = r.query['page'];
    final limit = int.parse(r.query['limit']!).clamp(1, cap);
    final hosts = <String, Json>{};
    final sessions = <Json>[], workspaces = <Json>[];
    for (final host in selected == null ? rows.keys : [selected]) {
      final start = page == null ? 0 : int.parse(page.split('+').last);
      if (page != null && cursor(host, start) != page) {
        hosts[host] = {'state': 'error', 'code': 'stale_cursor'};
        continue;
      }
      final items = rows[host]!;
      final next = start + limit;
      hosts[host] = {
        'state': 'ready',
        'hostRef': spaces[host]!['hostRef'],
        'hasMore': next < items.length,
        if (next < items.length) 'next': cursor(host, next),
      };
      workspaces.add({...spaces[host]!});
      sessions.addAll(items.skip(start).take(limit));
    }
    return {'hosts': hosts, 'workspaces': workspaces, 'sessions': sessions};
  }
}

String _next(DirectoryController directory, String host) =>
    string(object(object(directory.catalog['hosts'])[host])['next']);

Future<void> _more(DirectoryController directory, [String host = 'pi']) =>
    directory.more(host, _next(directory, host));

void main() {
  late Hub hub;
  late _Catalog source;
  late DirectoryController directory;

  setUp(() {
    hub = Hub();
    source = _Catalog(hub);
  });

  Future<void> start(WidgetTester t) async {
    directory = DirectoryController(ClientApi(hub));
    addTearDown(directory.dispose);
    await directory.connect();
    await t.pump();
    expect(directory.online, isTrue);
  }

  testWidgets('search, switch and go back to row 70 after catalog.changed', (
    t,
  ) async {
    final app = WorkbenchRuntime(
      localAgents: localAgents,
      channel: hub,
      storage: MemoryStore(),
    );
    directory = app.directory;
    t.view.devicePixelRatio = 1;
    t.view.physicalSize = const Size(1200, 760);
    addTearDown(t.view.reset);
    await t.pumpWidget(RovewireApp(runtime: app));
    await t.pumpAndSettle();
    await _more(directory);
    await t.pumpAndSettle();
    expect(directory.sessions.length, 100);
    expect(directory.allowed(SessionTarget(hub.rows.first)), isTrue);
    Future<void> chord(LogicalKeyboardKey key) async {
      final modifier = key == LogicalKeyboardKey.arrowLeft
          ? LogicalKeyboardKey.altLeft
          : LogicalKeyboardKey.controlLeft;
      await t.sendKeyDownEvent(modifier);
      await t.sendKeyEvent(key);
      await t.sendKeyUpEvent(modifier);
      await t.pumpAndSettle();
    }

    Future<void> open(Json row) async {
      await chord(LogicalKeyboardKey.keyK);
      await t.enterText(find.byType(EditableText).last, row['title']);
      await t.pumpAndSettle();
      expect(find.textContaining('已加载的会话中匹配 1 个会话'), findsOneWidget);
      await t.tap(find.text(row['title']).last);
      await t.pumpAndSettle();
      expect(
        app.sessions.current?.key,
        row['boundKey'],
        reason: app.sessions.message,
      );
    }

    await open(hub.rows.first);
    final observed = <int>[];
    directory.addListener(() => observed.add(directory.sessions.length));
    hub.emit('catalog.changed', {});
    await t.pumpAndSettle();
    expect(observed, isNotEmpty);
    expect(observed, everyElement(100));
    expect(directory.rowFor(SessionTarget(hub.rows.first)), isNotNull);
    await open(hub.rows.last);
    await chord(LogicalKeyboardKey.arrowLeft);
    expect(app.sessions.current?.key, 'binding-a');
    expect(app.sessions.subscriptions.owns('binding-a'), isTrue);
    expect(hub.count('submit'), 0);
    await t.pumpWidget(const SizedBox.shrink());
    await t.pumpAndSettle();
  });

  testWidgets('a host error restarts from page one in a single publication', (
    t,
  ) async {
    await start(t);
    source.generations['pi'] = 2;
    source.rows['pi']![0] = {...hub.rows.last, 'title': '新一批'};
    final observed = <String>[];
    directory.addListener(
      () => observed.add(
        '${directory.sessions.first['title']}/${directory.sessions.length}',
      ),
    );
    await _more(directory);
    expect(directory.sessions.length, 100);
    expect(directory.sessions.first['title'], '新一批');
    expect(directory.pages, isEmpty);
    expect(observed, ['独立的会话/50', '新一批/100']);
    expect(source.reads.map((r) => r.query['page']), [
      null,
      '1/pi+50',
      null,
      '2/pi+50',
    ]);
  });

  testWidgets(
    'simultaneous hosts finish independently and retain distinct depths',
    (t) async {
      source.add('codex', 400);
      source.add('dsh', 900);
      source.cap = 256;
      await start(t);
      final page = Completer<Json>();
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        if (r.query['host'] == 'pi' && !page.isCompleted) return page.future;
        return source.read(r);
      };
      final slow = _more(directory);
      final original = source.reads.last;
      await _more(directory);
      expect(source.reads.length, 2);
      for (var n = 0; n < 6; n++) {
        await _more(directory, 'codex');
      }
      page.complete(source.read(original));
      await slow;
      int size(String host) =>
          directory.sessions.where((row) => row['host'] == host).length;
      expect([size('pi'), size('codex'), size('dsh')], [100, 350, 50]);
      final count = source.reads.length;
      await directory.refresh();
      expect([size('pi'), size('codex'), size('dsh')], [100, 350, 50]);
      final replay = source.reads.skip(count);
      expect(replay.map((r) => r.query['host']), [
        null,
        'pi',
        'codex',
        'codex',
      ]);
      expect(replay.map((r) => r.query['limit']), ['50', '50', '256', '44']);
      expect(directory.pages, isEmpty);
      expect(directory.workspaces, hasLength(3));
    },
  );

  testWidgets(
    'refresh takes over an in-flight page, coalesces events and rejects its late failure',
    (t) async {
      await start(t);
      final slow = Completer<Json>(), first = Completer<Json>();
      var calls = 0;
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        return switch (++calls) {
          1 => slow.future,
          2 => first.future,
          _ => source.read(r),
        };
      };
      final pending = _more(directory);
      final refresh = directory.refresh();
      await t.pump();
      expect(calls, 2);
      for (var i = 0; i < 12; i++) {
        hub.emit('catalog.changed', {});
      }
      await t.pump();
      first.complete(source.read(source.reads.last));
      source.generations['pi'] = 2;
      await refresh;
      expect(calls, 4);
      expect(directory.sessions.length, 100);
      expect(_next(directory, 'pi'), '2/pi+100');
      slow.completeError(const ClientFailure('grant_denied'));
      await pending;
      expect(calls, 4);
      expect(directory.pages, isEmpty);
      expect(directory.sessions.length, 100);
      expect(directory.online, isTrue);
    },
  );

  testWidgets(
    'a second expiration stops the reset and manual retry skips the old cursor',
    (t) async {
      await start(t);
      await _more(directory);
      final before = directory.catalog;
      final count = source.reads.length;
      source.generations['pi'] = 2;
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        if (r.query['page'] != null) throw const ClientFailure('stale_cursor');
        return source.read(r);
      };
      await _more(directory);
      expect(source.reads.skip(count).map((r) => r.query['page']), [
        '1/pi+100',
        null,
        '2/pi+50',
      ]);
      expect(directory.catalog, same(before));
      expect(directory.pages, {'pi': 'error'});
      hub.handle = (r) =>
          r.endpoint == Endpoint.catalog ? source.read(r) : null;
      await _more(directory);
      expect(source.reads.skip(count + 3).map((r) => r.query['page']), [
        null,
        '2/pi+50',
        '2/pi+100',
      ]);
      expect(directory.sessions.length, 120);
      expect(directory.pages, isEmpty);
    },
  );

  testWidgets(
    'expiration halfway through refresh discards every slice from the failed chain',
    (t) async {
      source.add('pi', 250);
      await start(t);
      await _more(directory);
      await _more(directory);
      source.generations['pi'] = 2;
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        if (r.query['page'] == '2/pi+100') {
          source.generations['pi'] = 3;
          throw const ClientFailure('cursor_expired');
        }
        final data = source.read(r);
        data['sessions'] = [
          for (final row in objects(data['sessions']))
            {...row, 'title': '批次 ${source.generations['pi']}'},
        ];
        return data;
      };
      await directory.refresh();
      expect(directory.sessions.length, 150);
      expect(directory.sessions.map((row) => row['title']).toSet(), {'批次 3'});
      expect(_next(directory, 'pi'), '3/pi+150');
      expect(directory.pages, isEmpty);
    },
  );

  testWidgets(
    'a transient deep read failure keeps the old complete host and updates its sibling',
    (t) async {
      source.add('codex');
      await start(t);
      await _more(directory);
      source.rows['pi']![0] = {...hub.rows.last, 'title': '暂未核实'};
      source.rows['codex']![0] = {
        ...source.rows['codex']!.first,
        'title': '新标题',
      };
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        if (r.query['host'] == 'pi') throw const ClientFailure('timeout');
        return source.read(r);
      };
      await directory.refresh();
      expect(directory.sessions.length, 150);
      expect(directory.rowFor(SessionTarget(hub.rows.last))!['title'], '独立的会话');
      expect(
        directory.sessions.where((r) => r['host'] == 'codex').first['title'],
        '新标题',
      );
      expect(directory.pages, {'pi': 'error'});
      expect(directory.online, isTrue);
    },
  );

  testWidgets(
    'an insertion at the boundary is followed once and a deleted deep row is not cached',
    (t) async {
      source.add('pi', 400);
      final items = source.rows['pi']!;
      final target = SessionTarget(items[99]);
      await start(t);
      await _more(directory);
      items.insert(0, {...items[2], 'nativeHandle': 'new-row'});
      await directory.refresh();
      expect(directory.rowFor(target), isNotNull);
      expect(directory.sessions.length, 150);
      expect(_next(directory, 'pi'), '1/pi+150');
      items.removeWhere(target.matches);
      final count = source.reads.length;
      await directory.refresh();
      expect(directory.rowFor(target), isNull);
      expect(source.reads.length - count, 4);
      expect(
        directory.sessions.map((r) => r['nativeHandle']).toSet().length,
        directory.sessions.length,
      );
    },
  );

  testWidgets(
    'temporary rows repeat, become persistent once and do not add to requested depth',
    (t) async {
      final temporary = {...hub.rows.first, 'ephemeral': true}
        ..remove('nativeHandle');
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        final result = source.read(r);
        return {
          ...result,
          'sessions': [temporary, ...objects(result['sessions'])],
        };
      };
      await start(t);
      expect(directory.sessions.length, 51);
      await _more(directory);
      await directory.refresh();
      expect(source.reads[source.reads.length - 2].query['limit'], '100');
      expect(directory.sessions.length, 100);
      final row = directory.sessions.singleWhere(
        (r) => r['boundKey'] == 'binding-a',
      );
      expect(row['nativeHandle'], 'history-a');
      await _more(directory);
      expect(directory.sessions.length, 120);
    },
  );

  testWidgets('a cyclic cursor cannot grow a batch or retry forever', (
    t,
  ) async {
    source.add('pi', 500);
    await start(t);
    await _more(directory);
    final original = directory.catalog;
    hub.handle = (r) {
      if (r.endpoint != Endpoint.catalog) return null;
      final data = source.read(r);
      if (r.query['page'] == '1/pi+100') {
        object(object(data['hosts'])['pi'])['next'] = '1/pi+50';
      }
      return data;
    };
    await _more(directory);
    expect(source.reads.length, 6);
    expect(directory.pages['pi'], 'error');
    expect(directory.catalog, same(original));
  });

  testWidgets(
    'an installation change invalidates only that host before the fresh first page',
    (t) async {
      source.add('codex');
      Json installations(String id) => {
        'installations': [
          {'agent': 'pi', 'id': id, 'selected': true},
        ],
      };
      hub.status['connections'] = installations('one');
      await start(t);
      await _more(directory);
      await _more(directory, 'codex');
      final old = Completer<Json>(), fresh = Completer<Json>();
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        if (r.query['host'] == null) return fresh.future;
        if (r.query['host'] == 'pi') return old.future;
        return source.read(r);
      };
      final pending = _more(directory);
      final latePage = source.read(source.reads.last);
      hub.status['connections'] = installations('two');
      hub.emit('connections.changed', object(hub.status['connections']));
      await t.pump();
      expect(directory.sessions.where((r) => r['host'] == 'pi'), isEmpty);
      expect(directory.sessions.length, 100);
      fresh.complete(source.read(source.reads.last));
      await t.pump();
      old.complete(latePage);
      await pending;
      expect(directory.sessions.length, 150);
      expect(_next(directory, 'pi'), '1/pi+50');
      expect(_next(directory, 'codex'), '1/codex+100');
      expect(directory.pages, isEmpty);
    },
  );

  testWidgets(
    'a workspace grant changed between pages cannot be merged with the old grant',
    (t) async {
      await start(t);
      await _more(directory);
      final target = SessionTarget(hub.rows.first);
      expect(directory.allowed(target, write: true), isTrue);
      source.spaces['pi']!['canContinue'] = false;
      await _more(directory);
      expect(directory.allowed(target, write: true), isFalse);
      expect(directory.sessions.length, 50);
      expect(directory.rowFor(target), isNull);
      expect(source.reads.last.query['page'], isNull);
      expect(directory.pages, isEmpty);
    },
  );

  testWidgets(
    'a paired share revoked during a reset cannot be restored by a late response',
    (t) async {
      const host = 'lan-0123456789abcdef-codex';
      const identity = {
        'agentId': 'codex',
        'deviceId': 'peer',
        'shareId': 'share',
      };
      source.add(host);
      source.spaces[host]!.addAll(identity);
      source.rows[host] = [
        for (final row in source.rows[host]!) {...row, ...identity},
      ];
      object(object(hub.status['agents'])[host]).addAll({
        ...identity,
        'shares': [
          {'workspaceId': 'workspace-a', 'shareId': 'share'},
        ],
      });
      final peer = <String, dynamic>{
        'id': 'peer',
        'role': 'controller',
        'state': 'connected',
        'workspaces': [
          {'id': 'share'},
        ],
      };
      hub.status['lan'] = {'peer': peer};
      await start(t);
      expect(_next(directory, host), '1/$host+50');
      source.generations[host] = 2;
      final delayed = Completer<Json>();
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        if (r.query['host'] == host && r.query['page'] == null)
          return delayed.future;
        return source.read(r);
      };
      final pending = _more(directory, host);
      await t.pump();
      final reply = source.read(source.reads.last);
      peer['workspaces'] = [];
      hub.emit('status.changed', hub.status);
      await t.pump();
      delayed.complete(reply);
      await pending;
      expect(directory.sessions.map((r) => r['host']).toSet(), {'pi'});
      expect(directory.workspaces.map((r) => r['host']).toSet(), {'pi'});
      expect(_next(directory, host), isEmpty);
      expect(directory.pages, isEmpty);
      expect(directory.online, isTrue);
    },
  );

  testWidgets(
    'a small provider cap restores the intended page rather than walking the catalog',
    (t) async {
      source.cap = 5;
      await start(t);
      await _more(directory);
      source.generations['pi'] = 8;
      await _more(directory);
      expect(directory.sessions.length, 15);
      expect(_next(directory, 'pi'), '8/pi+15');
      expect(source.reads.length, 6);
      expect(directory.pages, isEmpty);
    },
  );

  testWidgets(
    'refresh uses bounded bulk reads and retries an expired first response only once',
    (t) async {
      source.add('pi', 2000);
      source.cap = 256;
      await start(t);
      for (var i = 0; i < 10; i++) {
        await _more(directory);
      }
      final count = source.reads.length;
      var first = true;
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        if (first) {
          first = false;
          throw const ClientFailure('stale_cursor');
        }
        return source.read(r);
      };
      await directory.refresh();
      final replay = source.reads.skip(count);
      expect(replay.map((r) => r.query['limit']), ['256', '256', '256', '38']);
      expect(replay.map((r) => r.query['page']), [
        null,
        null,
        '1/pi+256',
        '1/pi+512',
      ]);
      expect(directory.sessions.length, 550);
      expect(directory.pages, isEmpty);
    },
  );

  testWidgets(
    'an older page cannot bring a forgotten binding back into a refreshed list',
    (t) async {
      await start(t);
      await _more(directory);
      final stale = SessionTarget(hub.rows.first);
      final pending = Completer<Json>();
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        if (r.query['page'] == '1/pi+100') return pending.future;
        return source.read(r);
      };
      final read = _more(directory);
      final late = source.read(source.reads.last);
      source.generations['pi'] = 2;
      source.rows['pi']![69] = {...hub.rows.first}
        ..remove('boundKey')
        ..remove('sessionId');
      directory.forgetBinding(stale);
      expect(directory.rowFor(stale), isNull);
      await t.pump();
      pending.complete(late);
      await read;
      expect(directory.rowFor(stale)!['boundKey'], isNull);
      expect(directory.sessions.length, 120);
      expect(directory.pages, isEmpty);
    },
  );

  testWidgets(
    'a late directory reset cannot select the previous conversation or reclaim its subscription',
    (t) async {
      final app = WorkbenchRuntime(
        localAgents: localAgents,
        channel: hub,
        storage: MemoryStore(),
      );
      addTearDown(app.dispose);
      directory = app.directory;
      await app.start();
      await t.pump();
      await _more(directory);
      await app.sessions.open(hub.rows.first);
      await t.pump();
      expect(app.sessions.current?.key, 'binding-a');
      final reset = Completer<Json>();
      source.generations['pi'] = 2;
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        if (r.query['host'] == 'pi' && r.query['page'] == null)
          return reset.future;
        return source.read(r);
      };
      final paging = _more(directory);
      await t.pump();
      final first = source.read(source.reads.last);
      await app.sessions.open(hub.rows.last);
      final revision = app.sessions.selection;
      reset.complete(first);
      await paging;
      await t.pump();
      expect(directory.sessions.length, 120);
      expect(app.sessions.selection, revision);
      expect(app.sessions.current?.key, 'binding-b');
      expect(app.sessions.subscriptions.owns('binding-b'), isTrue);
      expect(hub.count('submit'), 0);
    },
  );

  testWidgets(
    'pickWorkspace waits for a new refresh before creating and sending the first turn',
    (t) async {
      final app = WorkbenchRuntime(
        localAgents: localAgents,
        channel: hub,
        storage: MemoryStore(),
      );
      directory = app.directory;
      final old = Completer<Json>(), granted = Completer<Json>();
      final empty = {
        ...hub.catalog,
        'sessions': <Json>[],
        'workspaces': <Json>[],
      };
      final ready = {...hub.catalog, 'sessions': <Json>[]};
      hub.status['connections'] = {'directories': <Json>[]};
      var catalogs = 0;
      hub.handle = (r) {
        switch (r.endpoint) {
          case Endpoint.catalog:
            return switch (++catalogs) {
              1 => empty,
              2 => old.future,
              3 => granted.future,
              _ => ready,
            };
          case Endpoint.pickWorkspace:
            hub.status['connections'] = {
              'directories': [
                {'id': 'workspace-a', 'path': '/work'},
              ],
            };
            return {'workspaceId': 'workspace-a'};
          case Endpoint.create:
            return {'session': hub.snapshots['binding-a']};
          default:
            return null;
        }
      };
      t.view.devicePixelRatio = 1;
      t.view.physicalSize = const Size(1200, 760);
      addTearDown(t.view.reset);
      await t.pumpWidget(RovewireApp(runtime: app));
      await t.pumpAndSettle();
      final field = find.byKey(const ValueKey('new-message'));
      await t.enterText(field, '确认后开始');
      final background = directory.refresh();
      await t.pump();
      expect(catalogs, 2);
      await t.tap(field);
      await t.sendKeyEvent(LogicalKeyboardKey.enter);
      await t.pump();
      final creates = hub.requests.where((r) => r.endpoint == Endpoint.create);
      expect(
        hub.requests.where((r) => r.endpoint == Endpoint.pickWorkspace),
        hasLength(1),
      );
      expect(creates, isEmpty);
      old.complete(empty);
      await t.pump();
      expect(catalogs, 3);
      expect(directory.refreshing, isTrue);
      expect(creates, isEmpty);
      expect(hub.count('submit'), 0);
      granted.complete(ready);
      await background;
      await t.pumpAndSettle();
      expect(creates.single.body['workspaceId'], 'workspace-a');
      expect(
        hub.requests.singleWhere((r) => r.action == 'submit').body['text'],
        '确认后开始',
      );
      await t.pumpWidget(const SizedBox.shrink());
      await t.pumpAndSettle();
    },
  );

  testWidgets('refresh requested before hello waits for the initial catalog', (
    t,
  ) async {
    directory = DirectoryController(ClientApi(hub));
    addTearDown(directory.dispose);
    final first = Completer<Json>();
    hub.handle = (r) => r.endpoint == Endpoint.catalog ? first.future : null;
    var finished = false;
    final opening = directory.refresh().then((_) => finished = true);
    await t.pump();
    expect(finished, isFalse);
    first.complete(source.read(source.reads.single));
    await opening;
    expect(directory.online, isTrue);
    expect(directory.sessions.length, 50);
  });

  testWidgets(
    'overlapping refresh futures wait for the final deep page and listener projection',
    (t) async {
      await start(t);
      await _more(directory);
      final first = Completer<Json>(), last = Completer<Json>();
      var count = 0;
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        if (++count == 1) return first.future;
        if (r.query['page'] != null) return last.future;
        return source.read(r);
      };
      final target = SessionTarget(hub.rows.first);
      String? title;
      directory.addListener(() => title = directory.rowFor(target)?['title']);
      final seen = <String?>[];
      final a = directory.refresh().then((_) => seen.add(title));
      await t.pump();
      final b = directory.refresh().then((_) => seen.add(title));
      first.complete(source.read(source.reads.last));
      source.rows['pi']![69] = {...hub.rows.first, 'title': '新授权目录中的会话'};
      await t.pump();
      expect(count, 3);
      expect(seen, isEmpty);
      expect(title, hub.rows.first['title']);
      last.complete(source.read(source.reads.last));
      await t.pump();
      expect(seen, ['新授权目录中的会话', '新授权目录中的会话']);
      await Future.wait([a, b]);
    },
  );

  for (final end in ['error', 'service.stopping', 'dispose', 'hello']) {
    testWidgets(
      'refresh waiters are released on $end without a late publication',
      (t) async {
        await start(t);
        final old = Completer<Json>(), trailing = Completer<Json>();
        var reads = 0, completed = 0;
        hub.handle = (r) {
          if (r.endpoint != Endpoint.catalog) return null;
          return switch (++reads) {
            1 => old.future,
            2 => trailing.future,
            _ => source.read(r),
          };
        };
        final a = directory.refresh().whenComplete(() => completed++);
        await t.pump();
        final b = directory.refresh().whenComplete(() => completed++);
        await t.pump();
        expect(completed, 0);
        old.complete(hub.catalog);
        await t.pump();
        expect(reads, 2);
        expect(completed, 0);
        switch (end) {
          case 'error':
            trailing.completeError(const ClientFailure('timeout'));
          case 'dispose':
            directory.disposeConnection();
          default:
            hub.emit(end, object(hub.fixture['hello']));
        }
        await t.pump();
        expect(completed, 2);
        await Future.wait([a, b]);
        expect(directory.refreshing, isFalse);
        expect(directory.online, end == 'hello');
        final result = directory.catalog;
        if (!trailing.isCompleted) trailing.complete(hub.catalog);
        await t.pump();
        expect(directory.catalog, same(result));
        expect(completed, 2);
      },
    );
  }

  for (final event in [
    'hello',
    'status.changed',
    'service.stopping',
    'dispose',
  ]) {
    testWidgets('late page cannot publish after $event', (t) async {
      await start(t);
      await _more(directory);
      final pending = Completer<Json>();
      hub.handle = (r) {
        if (r.endpoint != Endpoint.catalog) return null;
        if (r.query['page'] != null) return pending.future;
        return source.read(r);
      };
      final reading = _more(directory);
      final late = source.read(source.reads.last);
      if (event == 'dispose') {
        directory.disposeConnection();
      } else if (event == 'status.changed') {
        hub.status['instance'] = 'instance-b';
        hub.emit(event, hub.status);
      } else {
        hub.emit(event, object(hub.fixture['hello']));
      }
      await t.pump();
      pending.complete(late);
      await reading;
      expect(directory.pages, isEmpty);
      if (event == 'service.stopping') {
        expect(directory.phase, ConnectionPhase.stopped);
        expect(directory.sessions, isEmpty);
      } else {
        expect(directory.sessions.length, event == 'dispose' ? 100 : 50);
      }
    });
  }
}
