import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/background.dart';
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/identity.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/core/session.dart';
import 'package:rovewire_ui/src/timeline/model.dart';

import '../support/hub.dart';
import 'session_test.dart' show Desk, fails;

const _key = 'binding-a';
const _tool = <String, dynamic>{
  'kind': 'tool',
  'cursor': '52',
  'callId': 'job',
  'name': 'read',
  'status': 'completed',
  'argumentsState': 'available',
  'arguments': 'private-input',
  'availability': 'available',
  'output': 'private-output',
};
const _tag = 'abcd1111-2222-4333-8444-555555555555';

Json _stream(Json source) => {
  ...source,
  'running': true,
  'controls': {'turn_id': 't', 'active_attempt_id': 'a'},
  'activeAttemptId': 'a',
  'cut': '52',
  'next': '3',
  'hasMore': true,
  'rows': [
    {'kind': 'user', 'cursor': '3', 'text': 'public'},
    _tool,
  ],
  'live': {'epoch': 'stream', 'after': '9007199254740994'},
  'liveTools': [_tool],
  'drafts': [
    {'kind': 'text', 'block_id': 'reply', 'text': 'original'},
  ],
};

Json _page(String text) => {
  'rows': [
    {'kind': 'user', 'cursor': '2', 'text': text},
  ],
  'cut': '52',
  'hasMore': false,
};

void main() {
  late Hub hub;
  late Desk desk;
  late SessionController session;
  late Json initial;
  setUp(() {
    hub = Hub();
    initial = hub.snapshots[_key] = _stream(hub.snapshots[_key]!);
    desk = Desk(hub, MemoryStore());
    session = desk.session;
  });
  tearDown(() => desk.dispose());

  void connectPeer() {
    const peer = {
      'deviceId': 'peer',
      'agentId': 'pi',
      'shareId': 'share',
      'deviceInstance': 'remote-service',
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
    initial.addAll(peer);
  }

  for (final action in ['history', 'snapshot']) {
    testWidgets('a stale $action drops the view before reading one baseline', (
      t,
    ) async {
      if (action == 'snapshot') connectPeer();
      hub.snapshots[_key] = {
        ...initial,
        'rowsTag': _tag,
        if (action == 'history') 'rowsScope': 'local',
      };
      await desk.run(t);
      final gate = Completer<Json>();
      var expired = false;
      final reads = <ClientRequest>[];
      hub.handle = (r) {
        if (!expired && r.action == action) {
          expired = true;
          throw const ClientFailure('stale_cursor');
        }
        if (r.action != 'snapshot') return null;
        reads.add(r);
        return gate.future;
      };
      final reading = action == 'history' ? session.older() : session.sync();
      await t.pump();
      expect(session.current, isNull);
      expect(session.writable, isFalse);
      expect(session.loadingOlder, isFalse);
      expect(session.editor, isNull);
      gate.complete({
        'session': {
          ...initial,
          'generation': 2,
          'viewId': 'recovered',
          'rows': <Json>[],
          'drafts': <Json>[],
          'liveTools': <Json>[],
          'live': {'epoch': 'new', 'after': '0'},
        },
      });
      await reading;
      await t.pump();
      expect(reads, hasLength(1), reason: session.message);
      expect(reads.single.query, isEmpty);
      expect(session.current, isNotNull, reason: session.message);
      expect(session.current!.value['viewId'], 'recovered');
      expect(session.current!.value['activeAttemptId'], 'a');
      expect(session.current!.value.toString(), isNot(contains('private-')));
      expect(hub.count('submit'), 0);
    });
  }

  testWidgets(
    'a failed inline page can be retried without resetting the session',
    (t) async {
      await desk.run(t);
      hub.handle = (r) {
        if (r.action == 'history') throw const ClientFailure('timeout');
        return null;
      };
      final before = session.current!.value['rows'];
      await expectLater(session.older(reportFailure: true), fails('timeout'));
      expect(session.loadingOlder, isFalse);
      expect(session.message, isNull);
      expect(session.current!.value['rows'], same(before));
      hub.handle = (r) => r.action == 'history' ? _page('previous') : null;
      await session.older(reportFailure: true);
      expect(objects(session.current!.value['rows']).first['text'], 'previous');
      expect(hub.count('history'), 2);
      expect(hub.count('submit'), 0);
    },
  );

  testWidgets('a replacement baseline cannot change the peer process', (
    t,
  ) async {
    connectPeer();
    await desk.run(t);
    hub.handle = (r) {
      if (r.action == 'history') throw const ClientFailure('stale_cursor');
      if (r.action != 'snapshot') return null;
      return {
        'session': {...initial, 'deviceInstance': 'next-process'},
      };
    };
    await session.older();
    await t.pump();
    expect(session.current, isNull);
    expect(session.online, isFalse);
    expect(session.message, isNotEmpty);
  });

  testWidgets('a second stale baseline stays closed without retrying', (
    t,
  ) async {
    await desk.run(t);
    var reads = 0;
    hub.handle = (r) {
      if (r.action != 'snapshot') return null;
      reads++;
      throw const ClientFailure('stale_cursor');
    };
    await session.sync();
    await t.pump();
    expect(session.current, isNull);
    expect(session.selecting, isFalse);
    expect(reads, 2);
    expect(session.message, isNotEmpty);
  });

  testWidgets(
    'background summaries follow the attempt even when its ID returns',
    (t) async {
      hub.status.addAll({'revision': 4, 'capability': 'host_session_v1_r4'});
      hub.snapshots[_key] = {
        ...initial,
        'features': ['job.list'],
      };
      await desk.run(t);
      final pending = <Completer<Json>>[];
      final requests = <ClientRequest>[];
      hub.handle = (r) {
        if (r.body['op'] != 'job.list') return null;
        requests.add(r);
        final reply = Completer<Json>();
        pending.add(reply);
        return reply.future;
      };
      final tasks = BackgroundTasks(session);
      addTearDown(tasks.dispose);
      Future<void> answer(int i, String message) async {
        final request = requests[i];
        expect(request.body['revision'], 3);
        pending[i].complete({
          'body': {
            'method': 'host_exchange',
            'data': {
              'revision': 3,
              'request_id': request.body['request_id'],
              'op': 'job.list',
              'result': {
                'jobs': [
                  {
                    'job_id': 'same',
                    'state': 'completed',
                    'kind': 'build',
                    'progress': message,
                  },
                ],
              },
            },
          },
        });
        await t.pump();
      }

      Future<void> change(String id, int generation) async {
        hub.snapshots[_key] = {
          ...hub.snapshots[_key]!,
          'generation': generation,
          'activeAttemptId': id,
          'controls': {'turn_id': 't', 'active_attempt_id': id},
        };
        await session.sync();
      }

      await answer(0, 'first');
      expect(tasks.value.toString(), contains('first'));
      await change('b', 2);
      expect(tasks.value, isNull);
      await change('a', 3);
      expect(requests, hasLength(3));
      await answer(2, 'current');
      await answer(1, 'stale');
      expect(tasks.value.toString(), contains('current'));
      expect(tasks.value.toString(), isNot(contains('stale')));
      expect(hub.count('submit'), 0);
    },
  );

  testWidgets(
    'reconnect cannot revive withdrawn fields from the same binding',
    (t) async {
      await desk.run(t);
      hub.snapshots[_key] = {
        ...initial,
        'generation': 2,
        'liveTools': [
          {
            ..._tool,
            'argumentsState': 'restricted',
            'availability': 'restricted',
          },
        ],
      };
      await session.sync();
      expect(session.current!.value.toString(), isNot(contains('private-')));
      hub.snapshots[_key] = {...initial, 'generation': 3};
      await desk.directory.connect();
      await t.pump();
      expect(session.current!.value.toString(), isNot(contains('private-')));
      expect(session.current!.value['activeAttemptId'], 'a');
      expect(session.current!.value.toString(), contains('public'));
      expect(hub.count('submit'), 0);
      // A different history view owns its own call IDs.
      hub.snapshots[_key] = {...initial, 'viewId': 'other', 'generation': 4};
      await session.sync();
      expect(session.current!.value.toString(), contains('private-output'));
    },
  );

  testWidgets('an overtaken stream read cannot replace the fresh baseline', (
    t,
  ) async {
    await desk.run(t);
    final pending = Completer<Json>();
    var reads = 0;
    hub.handle = (r) =>
        r.action == 'snapshot' && ++reads == 1 ? pending.future : null;
    final first = session.sync();
    await t.pump();
    hub.snapshots[_key] = {
      ...initial,
      'generation': 2,
      'live': {'epoch': 'next', 'after': '0'},
      'drafts': [
        {'kind': 'text', 'text': 'fresh'},
      ],
    };
    await session.sync();
    pending.complete({
      'session': {...initial, 'generation': 2},
    });
    await first;
    expect(object(session.current!.value['live'])['epoch'], 'next');
    expect(objects(session.current!.value['drafts']).single['text'], 'fresh');
  });

  testWidgets(
    'a changed view is fenced while an omitted window is being repaired',
    (t) async {
      hub.snapshots[_key] = {...initial, 'rowsTag': _tag, 'rowsScope': 'local'};
      await desk.run(t);
      final gate = Completer<Json>();
      final fresh = {
        ...initial,
        'mode': 'read',
        'generation': 2,
        'viewId': 'limited',
        'drafts': <Json>[],
        'liveTools': <Json>[],
      };
      hub.handle = (r) {
        if (r.action != 'snapshot') return null;
        if (r.query.isEmpty) return gate.future;
        return {
          'session': {
            ...fresh,
            'rowsTag': _tag,
            'rowsScope': 'local',
            'rowsUnchanged': true,
          }..remove('rows'),
        };
      };
      final read = session.sync();
      await t.pump();
      expect(session.writable, isFalse);
      expect(session.current?.value.toString(), isNot(contains('private-')));
      gate.complete({'session': fresh});
      await read;
      await t.pump();
      expect(session.current!.target.readOnly, isTrue);
      expect(session.current!.value['viewId'], 'limited');
      expect(session.current!.value.toString(), isNot(contains('private-')));
      expect(hub.count('submit'), 0);
    },
  );

  testWidgets(
    'a changed session ID invalidates an ongoing open under the same binding key',
    (t) async {
      await desk.directory.connect();
      await t.pump();
      final gate = Completer<Json>();
      hub.handle = (r) => r.action == 'snapshot' ? gate.future : null;
      final opening = session.open(hub.rows.first);
      await t.pump();
      hub.rows.first['sessionId'] = 'replacement';
      await desk.directory.refresh();
      gate.complete({'session': initial});
      await opening;
      await t.pump();
      expect(session.current, isNull);
      expect(session.writable, isFalse);
      expect(session.editor, isNull);
      expect(hub.count('submit'), 0);
    },
  );

  testWidgets(
    'pages cannot cross an explicit view or binding even at the same cut',
    (t) async {
      await desk.run(t);
      for (final field in [
        'viewId',
        'epoch',
        'bindingId',
        'sessionId',
        'mode',
      ]) {
        hub.handle = (r) => r.action == 'history'
            ? {..._page('foreign'), field: 'other'}
            : null;
        await session.older();
        expect(
          session.current!.value.toString(),
          isNot(contains('foreign')),
          reason: field,
        );
        expect(session.loadingOlder, isFalse);
      }
      expect(hub.count('submit'), 0);
    },
  );

  testWidgets(
    'a catalog downgrade scrubs cached details before the next read',
    (t) async {
      await desk.run(t);
      session.addAttachments([
        {'resource_id': 'attach'},
      ]);
      hub.handle = (r) => r.action == 'history' ? _page('expanded') : null;
      await session.older();
      expect(session.current!.value.toString(), contains('expanded'));
      objects(hub.catalog['workspaces']).single['canContinue'] = false;
      final gate = Completer<Json>();
      hub.handle = (r) => r.action == 'snapshot' ? gate.future : null;
      await desk.directory.refresh();
      await t.pump();
      expect(session.writable, isFalse);
      expect(session.attachments, isEmpty);
      expect(session.current?.value.toString(), isNot(contains('private-')));
      gate.complete({'session': initial});
      await t.pump();
      expect(session.current!.target.readOnly, isTrue);
      expect(session.current!.value.toString(), contains('public'));
      expect(session.current!.value.toString(), isNot(contains('private-')));
      expect(session.current!.value.toString(), isNot(contains('expanded')));
      await expectLater(desk.send(), fails('grant_denied'));
      expect(hub.count('submit'), 0);
    },
  );

  testWidgets(
    'a read-only binding can be explicitly reopened with the same key',
    (t) async {
      hub.rows.first['mode'] = 'read';
      hub.snapshots[_key] = {
        ...initial,
        'mode': 'read',
        'rows': [
          {
            ..._tool,
            'argumentsState': 'restricted',
            'availability': 'restricted',
          },
        ],
        'liveTools': <Json>[],
      };
      await desk.run(t);
      final old = session.selection;
      expect(session.writable, isFalse);
      hub.rows.first['mode'] = 'continue';
      hub.snapshots[_key] = initial;
      await session.open(hub.rows.first);
      await t.pump();
      expect(session.selection, greaterThan(old));
      expect(session.writable, isTrue);
      expect(session.current!.value.toString(), contains('private-output'));
      expect(hub.requests.where((r) => r.endpoint == Endpoint.bind), isEmpty);
    },
  );

  testWidgets('an explicit withdrawal survives read-only and reopening', (
    t,
  ) async {
    const summary = {
      'kind': 'reasoning',
      'block_id': 'same',
      'availability': 'available',
      'text': 'withdrawn-summary',
    };
    hub.snapshots[_key] = {
      ...initial,
      'drafts': [summary],
    };
    await desk.run(t);
    hub.snapshots[_key] = {
      ...initial,
      'generation': 2,
      'drafts': [
        {...summary, 'availability': 'restricted'},
      ],
      'liveTools': [
        {..._tool, 'availability': 'restricted'},
      ],
    };
    await session.sync();
    for (final mode in ['read', 'continue']) {
      hub.rows.first['mode'] = mode;
      hub.snapshots[_key] = {
        ...initial,
        'generation': 3,
        'mode': mode,
        'drafts': [summary],
      };
      await session.open(hub.rows.first);
      await t.pump();
      final view = session.current!.value;
      expect(view['mode'], mode);
      expect(view.toString(), isNot(contains('withdrawn-summary')));
      expect(view.toString(), isNot(contains('private-output')));
      if (mode == 'continue')
        expect(view.toString(), contains('private-input'));
    }
  });

  testWidgets(
    'an old snapshot cannot undo a reset, even with a larger generation',
    (t) async {
      await desk.run(t);
      final delayed = Completer<Json>();
      var reads = 0;
      hub.handle = (r) =>
          r.action == 'snapshot' && ++reads == 1 ? delayed.future : null;
      final pending = session.sync();
      await t.pump();
      hub.snapshots[_key] = {
        ...initial,
        'generation': 2,
        'viewId': 'reset',
        'rows': <Json>[],
        'live': <String, dynamic>{},
        'drafts': <Json>[],
        'liveTools': <Json>[],
      };
      await session.sync();
      delayed.complete({
        'session': {...initial, 'generation': 99},
      });
      await pending;
      expect(session.current!.value['viewId'], 'reset');
      expect(session.current!.value['drafts'], isEmpty);
      expect(session.current!.value['liveTools'], isEmpty);
      expect(session.current!.generation, 2);
    },
  );

  testWidgets('a reset releases the old pager and ignores its delayed denial', (
    t,
  ) async {
    await desk.run(t);
    final old = Completer<Json>(), fresh = Completer<Json>();
    var reads = 0;
    hub.handle = (r) {
      if (r.action == 'history')
        return ++reads == 1 ? old.future : fresh.future;
      return null;
    };
    final first = session.older();
    await t.pump();
    hub.snapshots[_key] = {
      ...initial,
      'generation': 2,
      'viewId': 'replacement',
    };
    await session.sync();
    final second = session.older();
    await t.pump();
    old.completeError(const ClientFailure('revoked'));
    await first;
    expect(session.current?.value['viewId'], 'replacement');
    expect(session.loadingOlder, isTrue);
    expect(session.message, isNull);
    fresh.complete(_page('replacement page'));
    await second;
    expect(session.loadingOlder, isFalse);
    expect(session.current!.value.toString(), contains('replacement page'));
    expect(reads, 2);
  });

  testWidgets('an old page and change summary are fenced across A to B to A', (
    t,
  ) async {
    await desk.run(t);
    final page = Completer<Json>(), summary = Completer<Json>();
    hub.handle = (r) => switch (r.action) {
      'history' => page.future,
      'changes' => summary.future,
      _ => null,
    };
    final read = session.older();
    final change = session.action('changes', {
      'action': 'summary',
      'seq': 't',
    }, version: session.selection);
    await t.pump();
    hub.snapshots[_key] = {...initial, 'generation': 2, 'viewId': 'reset'};
    await session.sync();
    hub.snapshots[_key] = {...initial, 'generation': 3};
    await session.sync();
    final rejected = expectLater(change, fails('changed'));
    summary.complete({
      'result': {'summary': 'private-change'},
    });
    page.complete(_page('old page'));
    await read;
    await rejected;
    expect(session.current!.value.toString(), isNot(contains('old page')));
    expect(session.message, isNull);
  });

  test('an old stream cursor cannot roll back the visible attempt', () {
    final current = SessionSnapshot(initial);
    final changed = current.refresh({
      ...initial,
      'generation': 2,
      'live': {'epoch': 'stream', 'after': '9007199254740993'},
      'drafts': [
        {'kind': 'text', 'text': 'stale'},
      ],
    });
    expect(changed.value['drafts'], initial['drafts']);
    expect(changed.value['live'], initial['live']);
  });

  testWidgets(
    'a replacement baseline is authoritative after a stream overflow',
    (t) async {
      await desk.run(t);
      final next = {
        ...initial,
        'generation': 2,
        'live': {'epoch': 'fresh', 'after': '0'},
        'drafts': [
          {'kind': 'text', 'text': 'replacement'},
        ],
        'liveTools': [
          {
            ..._tool,
            'argumentsState': 'restricted',
            'availability': 'restricted',
          },
        ],
      };
      hub.snapshots[_key] = next;
      hub.emit('changed', {'binding_id': _key});
      await t.pump();
      await t.pump();
      final current = session.current!;
      expect(current.value['activeAttemptId'], 'a');
      final data = TimelineData.fromSnapshot(current.value);
      expect(
        data.items.whereType<TimelineGroup>().single.steps.single.hasDetail,
        isFalse,
      );
      expect(data.live.whereType<TimelineMessage>().single.text, 'replacement');
      expect(current.value.toString(), isNot(contains('private-')));
      expect(hub.count('submit'), 0);
    },
  );

  testWidgets(
    'reconnect revalidates the same attempt without accepting earlier reads',
    (t) async {
      await desk.run(t);
      final delayed = Completer<Json>();
      hub.handle = (r) => r.action == 'history' ? delayed.future : null;
      final read = session.older();
      await t.pump();
      hub.snapshots[_key] = {
        ...initial,
        'generation': 1,
        'live': {'epoch': 'fresh', 'after': '8'},
        'drafts': [
          {'kind': 'text', 'text': 'continued'},
        ],
      };
      await desk.directory.connect();
      expect(session.current, isNull);
      expect(session.disconnectedRun, _key);
      await t.pump();
      delayed.complete(_page('stale'));
      await read;
      await t.pump();
      expect(session.current!.value['activeAttemptId'], 'a');
      expect(session.current!.value.toString(), isNot(contains('stale')));
      expect(session.current!.value.toString(), contains('continued'));
      expect(hub.count('submit') + hub.count('resume'), 0);
      expect(hub.requests.where((r) => r.endpoint == Endpoint.bind), isEmpty);
    },
  );

  test(
    'an omitted history window cannot cross a changed permission preset',
    () {
      final current = SessionSnapshot({
        ...initial,
        'rowsTag': _tag,
        'rowsScope': 'local',
        'permissions': {'current': 'original'},
      });
      expect(
        () => current.refresh(
          {
            ...current.value,
            'generation': 2,
            'permissions': {'current': 'changed'},
            'rowsUnchanged': true,
          }..remove('rows'),
        ),
        fails('missing_window'),
      );
    },
  );
}
