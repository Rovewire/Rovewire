import 'dart:async';
import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/core/pending.dart';
import 'package:rovewire_ui/src/core/session.dart';
import 'package:rovewire_ui/src/core/storage.dart';

import '../support/hub.dart';
import 'session_test.dart' show Desk, fails;

class _PausedStorage extends MemoryStore {
  final saving = Completer<void>();
  final release = Completer<void>();

  @override
  Future<void> write(String key, String? value) async {
    if (key.startsWith('pending-') && value != null && !saving.isCompleted) {
      saving.complete();
      await release.future;
    }
    await super.write(key, value);
  }
}

class _NoDisplayStorage extends MemoryStore {
  @override
  Future<void> write(String key, String? value) async {
    if (key.startsWith('outgoing-')) throw StateError('storage unavailable');
    await super.write(key, value);
  }
}

Json _receipt(String id, String state, String effect) => {
  'receipt_id': id,
  'state': state,
  'effect': effect,
};

Json _card({String kind = 'permissions', bool blocking = true}) => {
  'interaction_id': 'interaction-a',
  'revision': '4',
  'kind': kind,
  'state': 'open',
  'is_blocking': blocking,
  'is_secret': false,
  'turn_id': 'turn-a',
  'attempt_id': 'attempt-a',
};

Json _asking(Json session, Json card) => {
  ...session,
  'running': true,
  'head': '17',
  'activeAttemptId': 'attempt-a',
  'controls': {
    'turn_id': 'turn-a',
    'active_attempt_id': 'attempt-a',
    'can_respond': true,
  },
  'permissions': {'current': 'limited'},
  'pending': [card],
  'summary': {
    'count': 1,
    'kinds': [card['kind']],
  },
};

void main() {
  late Hub hub;
  late Desk desk;
  late MemoryStore store;
  const a = 'binding-a';
  const prompt = '  第一条消息\n请保留原文。🙂  ';
  setUp(() {
    hub = Hub();
    store = MemoryStore();
    desk = Desk(hub, store);
  });
  tearDown(() => desk.dispose());

  Future<void> restart(WidgetTester t) async {
    await desk.session.editors.flush();
    await desk.records.flush();
    desk.dispose();
    desk = Desk(hub, store);
    await desk.run(t, open: false);
  }

  Future<void> change(WidgetTester t, Json patch) async {
    final old = hub.snapshots[a]!;
    final generation = integer(old['generation']) + 1;
    hub.snapshots[a] = {...old, ...patch, 'generation': generation};
    hub.emit('changed', {'binding_id': a});
    await t.pump();
    await t.pump();
    expect(desk.session.current!.generation, generation);
  }

  String pendingId() => desk.session.journal[desk.session.scope!]!.id;

  test(
    'recorded errors have a single effect and cannot accompany a receipt',
    () {
      for (final entry in {
        'admitted': Outcome.failedAfterSubmit,
        'applied': Outcome.failedAfterSubmit,
        'unknown': Outcome.unresolved,
        'none': Outcome.rejected,
      }.entries) {
        expect(
          classifyReceipt('a', {
            'found': true,
            'error': {'code': 'failed', 'effect': entry.key},
          }),
          entry.value,
        );
      }
    },
  );

  Future<_PausedStorage> pauseCard(WidgetTester t, Json card) async {
    desk.dispose();
    final paused = _PausedStorage();
    store = paused;
    desk = Desk(hub, store);
    hub.snapshots[a] = _asking(hub.snapshots[a]!, card);
    await desk.run(t);
    return paused;
  }

  Future<Json> answer([Json? payload]) => desk.session.action(
    'respond',
    payload ?? object(hub.fixture['answer']),
    version: desk.session.selection,
  );

  final changedCards = <String, Json>{
    'permission only': {
      'permissions': {'current': 'full'},
    },
    'active attempt': {'activeAttemptId': 'other'},
    'lost active task': {
      'activeAttemptId': null,
      'controls': {'can_respond': true},
    },
    'active turn': {
      'controls': {'can_respond': true, 'turn_id': 'other'},
    },
    'lost right to respond': {
      'controls': {'can_respond': false},
    },
    'claim required': {
      'summary': {'count': 1, 'claimable': true},
    },
    'already handled': {
      'summary': {'count': 0},
    },
    'removed': {'pending': []},
    'ambiguous': {
      'pending': [_card(), _card()],
    },
    for (final diff in <Json>[
      {'state': 'answered'},
      {'is_secret': true},
      {'is_blocking': false},
      {'kind': 'approval'},
      {'revision': '5'},
      {'attempt_id': 'other'},
      {'turn_id': 'other'},
      {'interaction_id': 'other'},
      {'title': '另一次授权'},
    ])
      diff.keys.single: {
        'pending': [
          {..._card(), ...diff},
        ],
      },
  };
  for (final changeCase in changedCards.entries) {
    testWidgets(
      'a changed card during journal save sends no answer (${changeCase.key})',
      (t) async {
        final paused = await pauseCard(t, _card());
        final sending = answer();
        await paused.saving.future;
        expect(hub.count('respond'), 0);
        await change(t, changeCase.value);
        paused.release.complete();
        await expectLater(sending, fails('stale_revision'));
        expect(hub.count('respond'), 0);
        expect(hub.count('pending'), 0);
        expect(desk.session.pending, isFalse);
        expect(desk.session.busy, isFalse);
        expect(desk.session.outgoing, isEmpty);
      },
    );
  }

  for (final kind in ['question', 'request_user_input']) {
    testWidgets(
      'non-blocking $kind keeps its original turn and frozen answer',
      (t) async {
        final paused = await pauseCard(t, _card(kind: kind, blocking: false));
        final payload = <String, dynamic>{
          'interactionId': 'interaction-a',
          'revision': '4',
          'answers': {'input': 'private-answer'},
        };
        final response = answer(payload);
        await paused.saving.future;
        object(payload['answers'])['input'] = 'changed';
        await change(t, {
          'head': '18',
          'activeAttemptId': 'attempt-b',
          'controls': {
            'turn_id': 'turn-b',
            'active_attempt_id': 'attempt-b',
            'can_respond': true,
          },
        });
        hub.handle = (r) {
          if (r.action != 'respond') return null;
          expect(object(r.body['answers'])['input'], 'private-answer');
          expect(store.data.values.join(), isNot(contains('private-answer')));
          final result = hub.accepted(r);
          object(object(result['result'])['receipt']).addAll({
            'entity_id': 'interaction-a',
            'turn_id': 'turn-a',
            'attempt_id': 'attempt-a',
          });
          return result;
        };
        paused.release.complete();
        await response;
        expect(hub.count('respond'), 1);
        expect(desk.session.pending, isFalse);
        expect(desk.session.outgoing, isEmpty);
      },
    );
  }

  testWidgets(
    'a new confirmation after a permission change is dispatched once',
    (t) async {
      final paused = await pauseCard(t, _card());
      final original = answer();
      await paused.saving.future;
      await change(t, {
        'permissions': {'current': 'changed'},
      });
      paused.release.complete();
      await expectLater(original, fails('stale_revision'));
      expect(hub.count('respond'), 0);
      hub.handle = (r) => r.action == 'respond' ? hub.accepted(r) : null;
      await answer();
      expect(hub.count('respond'), 1);
      expect(desk.session.busy, isFalse);
      expect(desk.session.outgoing, isEmpty);
    },
  );

  testWidgets(
    'answer recovery rejects another entity, task, operation or unsupported receipt state',
    (t) async {
      hub.snapshots[a] = _asking(hub.snapshots[a]!, _card());
      await desk.run(t);
      Json receipt = {};
      hub.handle = (r) {
        if (r.action == 'respond')
          throw const ClientFailure('outcome_unknown', unknown: true);
        if (r.action == 'lookup')
          return {
            'snapshot': hub.snapshots[a],
            'lookup': {'found': true, 'outcome': receipt},
          };
        return null;
      };
      await expectLater(answer(), fails('outcome_unknown'));
      final id = pendingId();
      final valid = {
        ..._receipt(id, 'accepted', 'admitted'),
        'entity_id': 'interaction-a',
        'turn_id': 'turn-a',
        'attempt_id': 'attempt-a',
      };
      expect(store.data.values.join(), isNot(contains('decline')));
      await restart(t);
      for (final patch in <Json>[
        {'entity_id': 'foreign'},
        {'attempt_id': 'foreign'},
        {'turn_id': 'foreign'},
        {'client_message_id': id},
        {'state': 'queued'},
        {'state': 'failed'},
        {'state': 'expired', 'effect': 'none'},
      ]) {
        receipt = {...valid, ...patch};
        await desk.session.reconcileWrite();
        expect(desk.session.pending, isTrue, reason: '$patch');
        await expectLater(answer(), fails('outcome_unknown'));
      }
      receipt = valid;
      await desk.session.reconcileWrite();
      expect(desk.session.busy, isFalse);
      expect(desk.session.outgoing, isEmpty);
      expect(hub.count('respond'), 1);
    },
  );

  for (final effect in ['admitted', 'applied']) {
    testWidgets(
      'failed/$effect ends the original write after restart, without replay',
      (t) async {
        await desk.run(t);
        desk.edit(prompt);
        Json lookup = {'found': false};
        hub.handle = (r) {
          if (r.action == 'submit') {
            // SessionHub.write can surface the state without the original effect.
            if (effect == 'applied') {
              throw ClientFailure.response({
                'status': 'error',
                'code': 'failed',
              }, 422);
            }
            throw const ClientFailure('outcome_unknown', unknown: true);
          }
          if (r.action == 'lookup') {
            return {'snapshot': hub.snapshots[a], 'lookup': lookup};
          }
          return null;
        };
        await expectLater(desk.send(), fails('outcome_unknown'));
        final id = pendingId();
        final journal = store.data[recordKey('pending', desk.session.scope!)]!;
        expect(
          object(jsonDecode(journal)).keys,
          unorderedEquals([
            'id',
            'instance',
            'binding',
            'session',
            'operation',
            'draftTag',
            'viewTag',
          ]),
        );
        expect(journal, isNot(contains('第一条消息')));
        expect(desk.session.outgoing, isEmpty);
        if (effect == 'applied') desk.edit('等待回执时写下的下一条');
        await restart(t);
        final s = desk.session;
        expect(s.busy, isTrue);
        expect(s.outgoing, isEmpty);
        await expectLater(desk.send(), fails('outcome_unknown'));
        final receipt = _receipt(id, 'failed', effect);
        lookup = {
          'found': true,
          'original_request_id': id,
          'outcome': receipt,
          'receipt': receipt,
          'result': {
            'receipt': {...receipt, 'client_message_id': id},
          },
        };
        await s.reconcileWrite();
        expect(s.message, contains('已受理，但执行失败'));
        expect(s.busy, isFalse);
        expect(s.pending, isFalse);
        expect(s.editor!.text, effect == 'applied' ? '等待回执时写下的下一条' : '');
        expect(s.outgoing.single, {
          'text': prompt,
          'requestId': id,
          'fileKinds': [],
          'executionFailed': true,
        });
        expect(store.data.containsKey(recordKey('pending', s.scope!)), isFalse);
        await s.reconcileWrite();
        await restart(t);
        expect(desk.session.outgoing.single['executionFailed'], isTrue);
        expect(hub.count('submit'), 1);
        expect(
          hub.requests
              .where((r) => r.action == 'lookup')
              .map((r) => r.body['requestId'])
              .toSet(),
          {id},
        );
        hub.handle = null;
        desk.edit('用户主动发送的新消息');
        await desk.send();
        expect(hub.count('submit'), 2);
        expect(desk.session.outgoing.map((c) => c['text']), [
          prompt,
          '用户主动发送的新消息',
        ]);
      },
    );
  }

  testWidgets(
    'missing, mismatched, contradictory and unknown evidence cannot unlock a submit',
    (t) async {
      await desk.run(t);
      desk.edit(prompt);
      Json lookup = {};
      hub.handle = (r) {
        if (r.action == 'submit') {
          return {
            ...hub.accepted(r),
            'outcome': _receipt(r.body['requestId'], 'failed', 'applied'),
          };
        }
        if (r.action == 'lookup')
          return {'snapshot': hub.snapshots[a], 'lookup': lookup};
        return null;
      };
      await expectLater(desk.send(), fails('outcome_unknown'));
      final id = pendingId();
      final failed = _receipt(id, 'failed', 'admitted');
      for (final patch in <Json>[
        {'found': false},
        {'outcome': null},
        {'outcome': _receipt(id, 'expired', 'unknown')},
        {'outcome': _receipt(id, 'outcome_unknown', 'unknown')},
        {'outcome': _receipt('foreign', 'failed', 'applied')},
        {
          'outcome': {...failed, 'client_message_id': 'foreign'},
        },
        {'outcome': failed, 'original_request_id': 'foreign'},
        {
          'outcome': failed,
          'result': {'session_id': 'session-b', 'receipt': failed},
        },
        {'outcome': failed, 'binding_id': 'binding-b'},
        {'outcome': failed, 'effect': 'unknown'},
        {
          'outcome': failed,
          'result': {
            'receipt': {...failed, 'effect': 'none'},
          },
        },
        {
          'outcome': failed,
          'error': {'effect': 'admitted'},
        },
        {
          'outcome': {...failed, 'attempt_id': 'a'},
          'receipt': {...failed, 'attempt_id': 'b'},
        },
        {'outcome': failed, 'operation': 'interaction.respond'},
        {
          'error': {'code': 'outcome_unknown', 'effect': 'none'},
        },
        {},
      ]) {
        lookup = {'found': true, ...patch};
        await desk.session.reconcileWrite();
        expect(desk.session.busy, isTrue, reason: '$patch');
        expect(pendingId(), id);
        expect(desk.session.editor!.text, prompt);
        expect(desk.session.outgoing, isEmpty);
        await expectLater(desk.send(), fails('outcome_unknown'));
      }
      lookup = {'found': true, 'outcome': _receipt(id, 'failed', 'none')};
      await desk.session.reconcileWrite();
      expect(desk.session.busy, isFalse);
      expect(desk.session.outgoing, isEmpty);
      expect(desk.session.editor!.text, prompt);
      expect(hub.count('submit'), 1);
    },
  );

  testWidgets(
    'an admitted start stays above early streamed text until native history catches up',
    (t) async {
      await desk.run(t);
      desk.edit(prompt);
      hub.handle = (r) {
        if (r.action != 'submit') return null;
        final response = hub.accepted(r);
        object(object(response['result'])['receipt'])['state'] = 'queued';
        return response;
      };
      await desk.send();
      expect(desk.session.editor!.text, isEmpty);
      expect(desk.session.outgoing.single['text'], prompt);
      await change(t, {
        'running': true,
        'drafts': [
          {'kind': 'text', 'text': '中间帧'},
        ],
      });
      expect(desk.session.outgoing.single['text'], prompt);
      await change(t, {
        'rows': [
          {'kind': 'user', 'cursor': '7', 'text': prompt.trim()},
        ],
      });
      expect(desk.session.outgoing, isEmpty);
      expect(hub.count('submit'), 1);
    },
  );

  testWidgets(
    'an admitted start already shown in the queue does not add a second bubble',
    (t) async {
      await desk.run(t);
      desk.edit(prompt);
      hub.handle = (r) {
        if (r.action != 'submit') return null;
        final response = hub.accepted(r);
        object(object(response['result'])['receipt'])['state'] = 'queued';
        object(response['snapshot'])['queue'] = [
          {'queue_id': 'q1', 'text': prompt},
        ];
        return response;
      };
      await desk.send();
      expect(desk.session.editor!.text, isEmpty);
      expect(desk.session.outgoing, isEmpty);
      expect(hub.count('submit'), 1);
    },
  );

  testWidgets(
    'accepted text survives A-B-A and restart, only its committed user row retires it',
    (t) async {
      await desk.run(t);
      desk.edit(prompt);
      await desk.send();
      final s = desk.session;
      final id = hub.requests
          .singleWhere((r) => r.action == 'submit')
          .body['requestId'];
      expect(s.editor!.text, isEmpty);
      expect(s.busy, isFalse);
      expect(s.outgoing.single, {
        'requestId': id,
        'text': prompt,
        'fileKinds': [],
        'executionFailed': false,
      });
      s.outgoing.single['text'] = '不能修改原件';
      await s.sync();
      expect(s.outgoing.single['text'], prompt);
      await s.open(hub.rows[1]);
      expect(s.outgoing, isEmpty);
      await s.open(hub.rows.first);
      expect(s.outgoing.single['text'], prompt);
      await restart(t);
      expect(desk.session.outgoing.single['text'], prompt);
      await change(t, {
        'rows': [
          {'kind': 'assistant', 'clientMessageId': id, 'text': prompt},
          {
            'kind': 'user',
            'clientMessageId': 'foreign',
            'cursor': '1',
            'text': prompt,
          },
        ],
      });
      expect(desk.session.outgoing.single['text'], prompt);
      await change(t, {
        'rows': [
          {'kind': 'user', 'clientMessageId': id, 'cursor': '2', 'text': '正式行'},
        ],
      });
      expect(desk.session.outgoing, isEmpty);
      expect(
        objects(desk.session.current!.value['rows']).single['text'],
        '正式行',
      );
      hub.snapshots[a]!['rows'] = [];
      await restart(t);
      expect(desk.session.outgoing, isEmpty);
      expect(hub.count('submit'), 1);
      expect(hub.count('lookup'), 0);
    },
  );

  testWidgets(
    'a late admission cannot replace the next draft or leak into another selection',
    (t) async {
      await desk.run(t);
      final ack = Completer<Json>();
      hub.handle = (r) => r.action == 'submit' ? ack.future : null;
      desk.edit(prompt);
      final sending = desk.send();
      await t.pump();
      final submit = hub.requests.singleWhere((r) => r.action == 'submit');
      desk.edit('新的输入');
      await desk.session.open(hub.rows[1]);
      ack.complete(hub.accepted(submit));
      await sending;
      expect(desk.session.outgoing, isEmpty);
      await desk.session.open(hub.rows.first);
      expect(desk.session.editor!.text, '新的输入');
      expect(desk.session.outgoing.single['text'], prompt);
      expect(hub.count('submit'), 1);
    },
  );

  testWidgets(
    'one native row can retire only one identical prompt across builds and restarts',
    (t) async {
      await desk.run(t);
      for (var i = 0; i < 2; i++) {
        desk.edit(prompt);
        await desk.send();
      }
      final last = desk.session.outgoing.last['requestId'];
      await change(t, {
        'rows': [
          {'kind': 'user', 'text': prompt, 'cursor': '1'},
        ],
      });
      expect(desk.session.outgoing.single['requestId'], last);
      expect(desk.session.outgoing.single['requestId'], last);
      await restart(t);
      expect(desk.session.outgoing.single['requestId'], last);
      expect(hub.count('submit'), 2);
    },
  );

  testWidgets(
    'a changed permission preset cannot resolve the old pending receipt',
    (t) async {
      hub.snapshots[a]!['permissions'] = {'current': 'original'};
      await desk.run(t);
      desk.edit(prompt);
      hub.handle = (r) {
        if (r.action == 'submit')
          throw const ClientFailure('timeout', unknown: true);
        if (r.action != 'lookup') return null;
        return {
          'lookup': {
            'found': true,
            'outcome': _receipt(r.body['requestId'], 'failed', 'applied'),
          },
          'snapshot': {
            ...hub.snapshots[a]!,
            'permissions': {'current': 'different'},
          },
        };
      };
      await expectLater(desk.send(), fails('timeout'));
      await desk.session.reconcileWrite();
      expect(desk.session.pending, isTrue);
      expect(desk.session.editor!.text, prompt);
      await desk.session.reconcileWrite();
      expect(hub.count('lookup'), 1);
      expect(hub.count('submit'), 1);
      expect(desk.session.outgoing, isEmpty);
    },
  );

  for (final scopeChange in <Json>[
    {
      'permissions': {'current': 'changed'},
    },
    {'epoch': '2'},
    {'viewId': 'new-view'},
  ]) {
    testWidgets(
      'an admitted copy is retired when ${scopeChange.keys.single} changes',
      (t) async {
        await desk.run(t);
        desk.edit(prompt);
        await desk.send();
        expect(desk.session.outgoing, hasLength(1));
        await change(t, scopeChange);
        expect(desk.session.outgoing, isEmpty);
        await desk.records.flush();
        expect(store.data.values.join(), isNot(contains('第一条消息')));
      },
    );
  }

  testWidgets(
    'an unreadable display record does not block authorized history',
    (t) async {
      await desk.run(t);
      store.data[recordKey('outgoing', desk.session.scope!)] = '{';
      await restart(t);
      expect(desk.session.online, isTrue);
      expect(desk.records.warning.value, isNotNull);
      expect(desk.session.outgoing, isEmpty);
      expect(hub.count('submit'), 0);
    },
  );

  testWidgets(
    'a failed local display save blocks dispatch and releases the write lock',
    (t) async {
      desk.dispose();
      store = _NoDisplayStorage();
      desk = Desk(hub, store);
      await desk.run(t);
      desk.edit(prompt);
      await expectLater(desk.send(), fails('storage'));
      expect(desk.session.busy, isFalse);
      expect(desk.session.editor!.text, prompt);
      expect(desk.session.outgoing, isEmpty);
      expect(hub.count('submit'), 0);
    },
  );

  testWidgets(
    'a committed row in the initial response never creates a duplicate',
    (t) async {
      await desk.run(t);
      desk.edit(prompt);
      hub.handle = (r) {
        if (r.action != 'submit') return null;
        hub.snapshots[a] = {
          ...hub.snapshots[a]!,
          'generation': 2,
          'rows': [
            {
              'kind': 'user',
              'clientMessageId': r.body['requestId'],
              'text': prompt,
            },
          ],
        };
        return hub.accepted(r);
      };
      await desk.send();
      expect(desk.session.outgoing, isEmpty);
      expect(desk.session.editor!.text, isEmpty);
      expect(store.data.values.join(), isNot(contains('第一条消息')));
      expect(hub.count('submit'), 1);
      expect(hub.count('lookup'), 0);
    },
  );

  testWidgets(
    'a late lookup cannot change the session selected in the meantime',
    (t) async {
      await desk.run(t);
      final late = Completer<Json>();
      desk.edit(prompt);
      hub.handle = (r) {
        if (r.action == 'submit')
          throw const ClientFailure('outcome_unknown', unknown: true);
        if (r.action == 'lookup') return late.future;
        return null;
      };
      await expectLater(desk.send(), fails('outcome_unknown'));
      final id = pendingId();
      final lookup = desk.session.reconcileWrite();
      await desk.session.open(hub.rows[1]);
      desk.edit('另一会话的输入');
      late.complete({
        'snapshot': hub.snapshots[a],
        'lookup': {
          'found': true,
          'outcome': _receipt(id, 'failed', 'admitted'),
        },
      });
      await lookup;
      expect(desk.session.current!.key, 'binding-b');
      expect(desk.session.editor!.text, '另一会话的输入');
      expect(desk.session.outgoing, isEmpty);
      await desk.session.open(hub.rows.first);
      await t.pump();
      expect(desk.session.outgoing.single['executionFailed'], isTrue);
      expect(hub.count('submit'), 1);
    },
  );

  testWidgets('a receipt retires only attachments present at dispatch', (
    t,
  ) async {
    await desk.run(t);
    final s = desk.session;
    final ack = Completer<Json>();
    hub.handle = (r) => r.action == 'submit' ? ack.future : null;
    desk.edit(prompt);
    s.addAttachments([
      {'resource_id': 'sent-file', 'kind': 'file'},
    ]);
    final write = s.action('submit', {
      'mode': 'start',
      'text': prompt,
      'files': ['sent-file'],
    }, version: s.selection);
    await t.pump();
    final submit = hub.requests.singleWhere((r) => r.action == 'submit');
    s.addAttachments([
      {'resource_id': 'later-image', 'kind': 'image'},
    ]);
    expect(store.data.values.join(), isNot(contains('sent-file')));
    ack.complete(hub.accepted(submit));
    await write;
    expect(s.attachments.single['resource_id'], 'later-image');
    expect(s.outgoing.single['fileKinds'], ['file']);
    expect(hub.count('submit'), 1);
  });

  testWidgets('attachment kinds survive recovery, grants and bytes never do', (
    t,
  ) async {
    hub.snapshots[a]!['cut'] = '9007199254740993';
    await desk.run(t);
    final s = desk.session;
    desk.edit(prompt);
    s.addAttachments([
      {'resource_id': 'private-image', 'kind': 'image', 'name': 'private-name'},
      {'resource_id': 'private-file', 'kind': 'file', 'bytes': 'private-bytes'},
    ]);
    await s.action('submit', {
      'text': prompt,
      'files': ['private-image', 'private-file'],
      'mode': 'start',
    }, version: s.selection);
    expect(s.attachments, isEmpty);
    expect(store.data.values.join(), isNot(contains('private-')));
    await restart(t);
    expect(desk.session.outgoing.single['fileKinds'], ['image', 'file']);
    expect(desk.session.attachments, isEmpty);
    final row = {'kind': 'user', 'text': prompt, 'cursor': '9007199254740994'};
    await change(t, {
      'rows': [row],
    });
    expect(desk.session.outgoing, hasLength(1));
    final image = {'type': 'image'};
    await change(t, {
      'rows': [
        {
          ...row,
          'cursor': '9007199254740993',
          'media': [image],
        },
      ],
    });
    expect(desk.session.outgoing, hasLength(1));
    await change(t, {
      'rows': [
        {
          ...row,
          'media': [image],
        },
      ],
    });
    expect(desk.session.outgoing, isEmpty);
  });

  for (final mode in ['queue', 'steer', 'follow_up']) {
    testWidgets(
      '$mode belongs to the running task, not the ordinary outgoing list',
      (t) async {
        final snapshot = hub.snapshots[a]!;
        final ops = object(object(snapshot['capabilities'])['operations']);
        if (mode == 'follow_up') {
          final cap = object(ops['message.submit']);
          (cap['placements'] as List).add({'mode': mode});
          (cap['modes'] as List).add(mode);
          (snapshot['submitModes'] as List).add(mode);
        }
        snapshot.addAll({
          'running': true,
          'queueRevision': '7',
          'activeAttemptId': 'attempt',
          'controls': {'can_steer': true, 'turn_id': 'turn'},
        });
        await desk.run(t);
        final s = desk.session;
        desk.edit(prompt);
        hub.handle = (r) {
          if (r.action != 'submit') return null;
          final response = hub.accepted(r);
          if (mode == 'queue')
            object(object(response['result'])['receipt'])['state'] = 'queued';
          return response;
        };
        await s.action('submit', {
          'mode': mode,
          'text': prompt,
          'files': [],
          'attemptId': 'attempt',
          'acknowledgedQueueRevision': '7',
        }, version: s.selection);
        expect(s.busy, isFalse);
        expect(s.editor!.text, isEmpty);
        expect(s.outgoing, isEmpty);
        expect(store.data.values.join(), isNot(contains('第一条消息')));
        expect(hub.count('submit'), 1);
      },
    );
  }
}
