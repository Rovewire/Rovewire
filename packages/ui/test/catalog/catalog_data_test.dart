import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/catalog/catalog.dart';
import 'package:rovewire_ui/src/core/json.dart';

import 'fixtures.dart';

List<String> keys(CatalogProjection view) => [
  for (final entry in view.entries)
    if (entry.session != null) entry.session!.key,
];

void main() {
  test('a transport failure marks only runs affected by the disconnect', () {
    final data = catalog(
      rows: [
        session('just-started'),
        session('in-flight', running: true),
        session('stopped')..['turnOutcome'] = 'interrupted',
        session('idle'),
      ],
    );
    CatalogData disconnected({required bool error}) => CatalogData.fromJson(
      status,
      data,
      connected: false,
      error: error,
      disconnectedRun: 'just-started',
    );
    final affected = disconnected(error: true).sessions;
    expect(
      affected.where((s) => s.signal == SessionSignal.failed).map((s) => s.key),
      unorderedEquals(['just-started', 'in-flight']),
    );
    expect(affected.firstWhere((s) => s.key == 'just-started').status, '连接异常');
    expect(
      disconnected(
        error: false,
      ).sessions.every((s) => s.signal == SessionSignal.none),
      isTrue,
    );
    final restored = CatalogData.fromJson(status, data);
    expect(
      restored.sessions.firstWhere((s) => s.key == 'in-flight').signal,
      SessionSignal.running,
    );
    expect(
      restored.sessions.firstWhere((s) => s.key == 'stopped').signal,
      SessionSignal.completed,
    );
  });
  test(
    'no blue signal from a tool result, an idle gap, or an active attempt',
    () {
      const end = {'kind': 'turn', 'status': 'completed'};
      for (final snapshot in [
        {
          'rows': [
            {'kind': 'tool', 'status': 'completed'},
          ],
        },
        {
          'rows': [
            end,
            {'kind': 'user'},
          ],
        },
        {
          'rows': [
            end,
            {'kind': 'gap'},
          ],
        },
        {
          'rows': [end],
          'running': true,
        },
        {
          'rows': [end],
          'activeAttemptId': 'next',
        },
      ]) {
        expect(terminalOutcome(snapshot), isEmpty);
      }
      expect(
        terminalOutcome({
          'rows': [end],
        }),
        'completed',
      );
    },
  );
  test(
    'native results replace only the same temporary binding across pages',
    () {
      final temporary = session('live')
        ..remove('nativeHandle')
        ..['ephemeral'] = true;
      final history = session('live');
      for (final rows in [
        [temporary, history],
        [history, temporary],
      ]) {
        final data = CatalogData.fromJson(status, catalog(rows: rows));
        expect(data.sessions.single.row, same(history));
      }
      for (final other in [
        {...history, 'workspaceId': 'maps'},
        {...history, 'sessionId': 'another-session'},
        {...history, 'boundKey': 'different'},
      ]) {
        final data = CatalogData.fromJson(
          status,
          catalog(rows: [temporary, other]),
        );
        expect(data.sessions, hasLength(2));
      }
    },
  );
  test(
    'a just-bound native history is highlighted without changing the callback row',
    () {
      final initial = session('first')
        ..remove('boundKey')
        ..remove('sessionId');
      final sameHandle = {...initial, 'workspaceId': 'maps'};
      final snapshot = {
        ...initial,
        'key': 'bound',
        'sessionId': 'live',
        'bindingId': 'bound',
        'running': true,
        'summary': {'count': 1},
      };
      final data = CatalogData.fromJson(
        status,
        catalog(rows: [initial, sameHandle]),
        snapshots: {'bound': snapshot},
        activeKey: 'bound',
        draftKeys: {'bound'},
      );
      final selected = data.sessions.first;
      expect(selected.key, 'bound');
      expect(selected.awaiting, isTrue);
      expect(selected.hasDraft, isTrue);
      expect(selected.row, same(initial));
      expect(selected.row.containsKey('boundKey'), isFalse);
      expect(data.sessions.last.key, isEmpty);
      expect(data.sessions.last.hasDraft, isFalse);
      expect(data.sessions.last.running, isFalse);
    },
  );

  test(
    'time labels follow one reference, including future activity and day boundaries',
    () {
      final now = DateTime(2026, 12, 27, 10, 15);
      final data = CatalogData.fromJson(
        status,
        catalog(
          rows: [
            for (final minutes in [-1, 2, 180, 1440, 10080])
              session(
                'time-$minutes',
                time: now
                    .subtract(Duration(minutes: minutes))
                    .millisecondsSinceEpoch,
              ),
          ],
        ),
        now: now,
      );
      expect(data.sessions.map((s) => s.relativeTime()), [
        '刚刚',
        '2m',
        '3h',
        '1d',
        '12/20',
      ]);
    },
  );
  test(
    'effective activity, task order, stable ties, read-only and general last',
    () {
      final data = CatalogData.fromJson(
        status,
        catalog(
          rows: [
            session('general', id: '', pending: 1, time: 200),
            session('a', time: 10),
            session('b', time: 10),
            {
              ...session('read', time: 90),
              'mode': 'read',
              'occupancy': 'external_locked',
            },
            session('working', time: 1, running: true),
            session('ask', time: 2, pending: 3),
            session('other', id: 'maps', time: 95),
          ],
        ),
      );
      final tree = CatalogProjection(data);
      expect(keys(tree), [
        'ask',
        'working',
        'a',
        'b',
        'read',
        'other',
        'general',
      ]);
      expect(tree.entries.first.group!.name, '航线规划');
      expect(tree.entries[tree.entries.length - 2].group!.name, '通用会话');
      expect(tree.awaiting, 2);
      expect(tree.running, 1);
      expect(data.sessions[3].status, '外部运行中');
      expect(keys(CatalogProjection(data, recent: true)), [
        'general',
        'other',
        'read',
        'a',
        'b',
        'ask',
        'working',
      ]);
      expect(keys(CatalogProjection(data, filter: CatalogFilter.awaiting)), [
        'ask',
        'general',
      ]);
    },
  );

  test(
    'groups by normalized path and resolves IDs independently of Agent labels',
    () {
      final data = CatalogData.fromJson(
        status,
        catalog(
          directories: [
            directory(path: r'C:\project\app\'),
            directory(host: 'codex', id: 'c', path: 'C:/project/app'),
            directory(id: 'm', path: '/test/app', create: false),
          ],
          rows: [
            session('p'),
            session('c', host: 'codex', id: 'c'),
            session('m', id: 'm'),
          ],
        ),
      );
      expect(data.directories.map((d) => d.displayName), [
        'app · project',
        'app · test',
      ]);
      final shared = data.directories.first;
      expect(shared.target(data.agents['pi']!), 'workspace');
      expect(shared.target(data.agents['codex']!), 'c');
      expect(data.directories.last.target(data.agents['pi']!), isNull);
      expect(keys(CatalogProjection(data, query: 'PROJECT/APP')), ['p', 'c']);
      expect(
        keys(
          CatalogProjection(
            data,
            query: 'codex',
            host: 'pi',
            filter: CatalogFilter.awaiting,
          ),
        ),
        ['c'],
      );
      expect(keys(CatalogProjection(data, query: '本机')), ['p', 'c', 'm']);
      expect(keys(CatalogProjection(data, query: 'session-m')), ['m']);
      final nested = CatalogProjection(
        data,
        grouping: CatalogGrouping.workspaceAgent,
      );
      expect(
        nested.entries.where((e) => e.group?.isAgent == true),
        hasLength(3),
      );
      final byAgent = CatalogProjection(
        data,
        grouping: CatalogGrouping.agentWorkspace,
      );
      expect(
        byAgent.entries.where((e) => e.group?.isAgent == true),
        hasLength(2),
      );
      expect(keys(byAgent), ['p', 'm', 'c']);
    },
  );

  test(
    'empty and ambiguous grants are visible without default creation fallback',
    () {
      final data = CatalogData.fromJson(
        status,
        catalog(
          rows: [],
          directories: [
            directory(),
            directory(id: 'other'),
            directory(host: 'codex', id: 'third', create: false),
          ],
        ),
      );
      final dir = data.directories.single;
      expect(dir.target(data.agents['pi']!), isNull);
      expect(dir.target(data.agents['codex']!), isNull);
      expect(CatalogProjection(data).entries.single.group!.sessions, isEmpty);
      expect(CatalogProjection(data, recent: true).entries, isEmpty);
      expect(CatalogProjection(data, query: '').entries, isEmpty);
    },
  );

  test(
    'only a matching live binding overrides activity, pending and unfinished flags',
    () {
      final before = session('before', time: 11),
          active = session('active', pending: 1, running: true, time: 13);
      final stale = session('stale', time: 15);
      final data = CatalogData.fromJson(
        status,
        catalog(rows: [before, active, stale]),
        activeKey: 'active',
        snapshots: {
          'before': {
            ...before,
            'key': 'before',
            'running': true,
            'lastActivity': 30,
          },
          'active': {
            ...active,
            'key': 'active',
            'summary': {
              'count': 0,
              'kinds': ['permission'],
            },
            'running': false,
            'queue': [
              {'id': 'q'},
            ],
            'lastActivity': 20,
          },
          'stale': {
            ...stale,
            'key': 'stale',
            'nativeHandle': 'other',
            'running': true,
          },
        },
        draftKeys: {'stale', 'before'},
        unreadKeys: {'active', 'before'},
        unfinishedKeys: {'stale'},
      );
      final sessions = data.sessions;
      expect(sessions.first.hasDraft, isTrue);
      expect(sessions.first.unread, isTrue);
      expect(sessions.first.running, isFalse);
      expect(sessions.first.lastActivity, 11);
      expect(sessions[1].unread, isFalse);
      expect(sessions[1].status, '排队中 1');
      expect(sessions[1].awaiting, isFalse);
      expect(sessions.last.hasDraft, isFalse);
      expect(sessions.last.unfinished, isFalse);
      expect(keys(CatalogProjection(data, recent: true)), [
        'active',
        'stale',
        'before',
      ]);
    },
  );

  test('invalid activity and host-local opaque IDs never surface as names', () {
    const opaque = '478b30fa-84d2-4ecd-9491-bd1e534073d8';
    final data = CatalogData.fromJson(
      status,
      catalog(
        directories: [],
        rows: [
          {...session('one', id: opaque, title: ''), 'lastActivity': 'invalid'},
          {...session('two', id: opaque, title: ''), 'lastActivity': -1},
          {
            ...session('three', id: opaque, title: '  '),
            'lastActivity': 9000000000000000,
          },
        ],
      ),
    );
    expect(data.sessions.first.directory.name, '本地工作区');
    expect(data.sessions.map((s) => s.displayTitle).toSet(), hasLength(3));
    expect(data.sessions.map((s) => s.lastActivity), everyElement(0));
    expect(data.sessions.first.relativeTime(DateTime.utc(2026)), isEmpty);
  });

  test(
    'changing local directory permissions drops rows and their stale pagination token',
    () {
      final data = CatalogData.fromJson({
        ...status,
        'connections': {
          'directories': [
            {'id': 'maps', 'path': '/work/离线地图'},
            {'id': 'workspace', 'path': '/changed'},
          ],
        },
      }, catalog(more: true));
      expect(data.sessions.map((v) => v.key), ['maps']);
      expect(data.directories.single.name, '离线地图');
      expect(data.pages, isEmpty);
      expect(
        CatalogData.fromJson({
          ...status,
          'agents': <String, dynamic>{},
        }, catalog()).sessions,
        isEmpty,
      );
      expect(
        CatalogData.fromJson({
          ...status,
          'agents': {
            'pi': {'hostRef': 'different'},
          },
        }, catalog()).sessions,
        isEmpty,
      );
    },
  );

  test(
    'paired access follows current device, controller role and exact share',
    () {
      const host = 'lan-0123456789abcdef-pi';
      const Json row = {
        'host': host,
        'hostRef': 'remote-ref',
        'deviceId': 'study',
        'agentId': 'pi',
        'workspaceId': 'work',
        'shareId': 'share',
        'deviceName': '旧设备名',
      };
      final remote = {
        ...row,
        'title': '远端记录',
        'boundKey': 'key',
        'sessionId': 's',
        'running': true,
      };
      CatalogData paired({
        bool offline = false,
        String device = 'study',
        String role = 'controller',
        String share = 'share',
        String binding = 's',
        bool duplicate = false,
      }) => CatalogData.fromJson(
        {
          'ready': true,
          'lan': {
            'local': {'id': 'here'},
            'peer': {
              'id': device,
              'name': '观测站',
              'role': role,
              'state': offline ? 'retrying' : 'connected',
              'workspaces': [
                {'id': share},
              ],
            },
          },
          'agents': {
            host: {
              ...row,
              'label': 'Pi',
              'connected': !offline,
              'shares': [
                {'workspaceId': 'work', 'shareId': 'share'},
                if (duplicate) {'workspaceId': 'work', 'shareId': 'share2'},
              ],
            },
          },
        },
        {
          'workspaces': [
            {
              ...row,
              'label': '远端项目',
              'offline': offline,
              'canCreate': !offline,
              'canRead': !offline,
              'canContinue': !offline,
            },
          ],
          'sessions': [
            {...remote, 'offline': offline},
          ],
        },
        snapshots: {
          'key': {...remote, 'sessionId': binding, 'key': 'key'},
        },
      );
      final connected = paired();
      expect(connected.sessions.single.location, '观测站 / 远端项目');
      expect(
        connected.directories.single.target(connected.agents[host]!),
        'work',
      );
      expect(
        CatalogProjection(connected, device: CatalogDevice.local).entries,
        isEmpty,
      );
      expect(
        CatalogProjection(connected, device: CatalogDevice.peer).running,
        1,
      );
      final cached = paired(offline: true);
      expect(cached.sessions.single.status, '离线，只读快照');
      expect(cached.sessions.single.running, isFalse);
      expect(cached.sessions.single.readOnly, isTrue);
      expect(cached.directories.single.target(cached.agents[host]!), isNull);
      expect(
        paired(offline: true, binding: 'stale').sessions.single.enabled,
        isFalse,
      );
      for (final changed in [
        paired(device: 'new'),
        paired(role: 'host'),
        paired(share: 'new'),
        paired(duplicate: true),
      ]) {
        expect(changed.sessions, isEmpty);
        expect(changed.directories, isEmpty);
      }
    },
  );

  test(
    'opaque fold keys restore only the chosen branches and never persist identity',
    () {
      final data = CatalogData.fromJson(status, catalog(more: true));
      final first = CatalogProjection(
        data,
        grouping: CatalogGrouping.workspaceAgent,
      );
      final folds = first.entries
          .where((e) => e.group != null)
          .map((e) => e.group!.id)
          .toSet();
      final revealed = CatalogProjection(
        data,
        folds: folds,
        grouping: CatalogGrouping.workspaceAgent,
        revealKey: 'route',
      );
      expect(revealed.revealed, hasLength(2));
      expect(keys(revealed), ['route']);
      final prefs = CatalogPreferences.fromJson({
        'view': 'recent',
        'grouping': 'workspace-agent',
        'folds': [...folds, 'raw-id'],
        'positions': {
          'recent': 3.25,
          'workspace': -1,
          'test': 9000,
          'workspace-agent': double.infinity,
        },
      });
      final stored = prefs.toJson(4);
      expect(stored['positions'], {'recent': 3.25});
      expect(stored['folds'], hasLength(folds.length));
      expect(
        stored.toString(),
        isNot(
          matches(RegExp('raw-id|航线|cursor|workspaceId|route|codex|ref-pi')),
        ),
      );
    },
  );
}
