import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/identity.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/timeline/timeline.dart';

import '../support/hub.dart';
import 'view_test.dart' show Pane, session, text;

const _tool = <String, dynamic>{
  'kind': 'tool',
  'cursor': '11',
  'name': 'bash',
  'callId': 'call',
  'status': 'completed',
  'argumentsState': 'available',
  'arguments': {'command': 'private-input'},
  'availability': 'available',
  'output': 'private-output',
  'error': 'private-error',
  'details': {'diff': 'private-patch'},
  'exitCode': 17,
};
const _summary = <String, dynamic>{
  'kind': 'reasoning',
  'block_id': 'thought',
  'availability': 'available',
  'text': 'private-thought',
};
const _denied = <String, dynamic>{
  'callId': 'call',
  'status': 'running',
  'argumentsState': 'restricted',
  'availability': 'restricted',
};

List<TimelineStep> _steps(TimelineData data) =>
    data.items.whereType<TimelineGroup>().expand((g) => g.steps).toList();

String _search(TimelineData data) =>
    _steps(data).expand((s) => s.searchable).join();

void main() {
  test('a disconnected pane exposes no transcript, queue, or live content', () {
    final data = TimelineData.fromSnapshot({
      'mode': 'continue',
      'rows': [
        _tool,
        {'kind': 'user', 'text': 'private-user'},
      ],
      'drafts': [_summary],
      'liveTools': [_tool],
      'queue': [
        {'placement': 'next_step', 'text': 'private-message'},
      ],
    }, bindingReady: false);
    expect(data.items, isEmpty);
    expect(data.turns, isEmpty);
    expect(data.bindingReady, isFalse);
  });

  test(
    'a repeated call ID in a later attempt does not inherit the old output',
    () {
      final data = TimelineData.fromSnapshot({
        'running': true,
        'activeAttemptId': 'b',
        'controls': {'turn_id': 't', 'active_attempt_id': 'b'},
        'rows': [
          {..._tool, 'attemptId': 'a', 'turnId': 't'},
        ],
        'liveTools': [
          {..._denied, 'attemptId': 'b', 'turnId': 't', 'name': 'read'},
        ],
      });
      final steps = _steps(data);
      expect(steps.map((step) => step.callId), ['call', 'call']);
      expect(steps.first.output, 'private-output');
      expect(steps.last.hasDetail, isFalse);
      expect(steps.last.status, 'running');
      expect(steps.first.id, isNot(steps.last.id));
    },
  );

  test(
    'an old attempt cannot publish either prose or tools into a new attempt',
    () {
      final snapshot = SessionSnapshot({
        ...Hub().snapshots['binding-a']!,
        'running': true,
        'activeAttemptId': 'new',
        'controls': {'turn_id': 'turn', 'active_attempt_id': 'new'},
        'live': {
          'epoch': 'stale',
          'after': '2',
          'attempt_id': 'old',
          'turn_id': 'turn',
        },
        'drafts': [
          _summary,
          {'kind': 'text', 'text': 'private-text'},
        ],
        'liveTools': [_tool],
      });
      expect(snapshot.value['liveTools'], isEmpty);
      expect(snapshot.value['drafts'], isEmpty);
      expect(snapshot.value.toString(), isNot(contains('private-')));
    },
  );

  test(
    'the history projection keeps its identity after details were removed',
    () {
      final source = {
        ...Hub().snapshots['binding-a']!,
        'rows': [_tool],
        'mode': 'read',
        'running': true,
      };
      final snapshot = SessionSnapshot(source);
      final one = TimelineData.fromSnapshot(snapshot.value);
      final next = snapshot.refresh({
        ...source,
        'generation': 2,
        'drafts': [
          {'kind': 'text', 'text': 'new reply'},
        ],
      });
      final two = TimelineData.fromSnapshot(next.value, previous: one);
      expect(two.history, same(one.history));
      expect(_search(two), isNot(contains('private-')));
    },
  );

  test('a sparse live completion cannot replace a committed result', () {
    final data = TimelineData.fromSnapshot({
      'rows': [_tool],
      'liveTools': [
        {'callId': 'call', 'status': 'completed', 'name': 'bash'},
      ],
    });
    final step = _steps(data).single;
    expect(step.output, 'private-output');
    expect(step.errorText, 'private-error');
    expect(step.diff, 'private-patch');
    expect(step.cursor, '11');
  });

  test(
    'unrecorded tool fields are discarded without revoking a later grant',
    () {
      final value = {
        ...Hub().snapshots['binding-a']!,
        'rows': [
          {
            ..._tool,
            'argumentsState': 'not_recorded',
            'availability': 'not_recorded',
          },
        ],
      };
      final first = SessionSnapshot(value);
      expect(first.value.toString(), isNot(contains('private-')));
      expect(
        objects(first.value['rows']).single.containsKey('exitCode'),
        isFalse,
      );
      final next = first.refresh({
        ...value,
        'generation': 2,
        'rows': [_tool],
      });
      expect(
        _search(TimelineData.fromSnapshot(next.value)),
        contains('private-input'),
      );
      expect(
        _steps(TimelineData.fromSnapshot(next.value)).single.output,
        'private-output',
      );
    },
  );

  test('a withdrawn child also invalidates its message summary on replay', () {
    const message = {
      'kind': 'assistant',
      'messageId': 'm',
      'reasoningState': 'available',
      'reasoning': 'private-aggregate',
      'text': 'public reply',
    };
    final value = Hub().snapshots['binding-a']!;
    final first = SessionSnapshot({
      ...value,
      'rows': [
        {
          ...message,
          'blocks': [
            {'kind': 'reasoning', 'blockId': 'b', 'availability': 'restricted'},
            {'kind': 'text', 'text': 'public reply'},
          ],
        },
      ],
    });
    expect(first.value.toString(), isNot(contains('private-aggregate')));
    final replay = first.refresh({
      ...value,
      'generation': 2,
      'rows': [message],
    });
    expect(replay.value.toString(), isNot(contains('private-aggregate')));
    expect(replay.value.toString(), contains('public reply'));
    expect(
      _search(TimelineData.fromSnapshot(replay.value)),
      isNot(contains('private-')),
    );
  });

  test('withdrawing only the result preserves separately visible input', () {
    final data = TimelineData.fromSnapshot({
      'rows': [
        _tool,
        {
          'kind': 'tool',
          'callId': 'call',
          'cursor': '12',
          'status': 'completed',
          'availability': 'restricted',
          'restricted': true,
        },
      ],
    });
    final step = _steps(data).single;
    expect(step.searchable.join(), contains('private-input'));
    expect(step.output, isEmpty);
    expect(step.errorText, isEmpty);
    expect(step.diff, isEmpty);
    expect(step.cursor, '11');
  });

  test(
    'an inline live tool finishes the matching persisted call only once',
    () {
      final data = TimelineData.fromSnapshot({
        'running': true,
        'rows': [
          {
            'kind': 'tool',
            'cursor': '11',
            'callId': 'call',
            'status': 'running',
          },
        ],
        'drafts': [
          {..._tool, 'kind': 'tool_call'},
        ],
      });
      final step = _steps(data).single;
      expect(step.status, 'completed');
      expect(step.output, 'private-output');
      expect(step.cursor, '11');
    },
  );

  test('only explicitly public summaries are projected', () {
    final data = TimelineData.fromSnapshot({
      'rows': [
        {'kind': 'assistant', 'reasoning': 'private-aggregate'},
        {
          'kind': 'assistant',
          'blocks': [
            {'kind': 'reasoning', 'text': 'private-block'},
          ],
        },
      ],
      'drafts': [
        {'kind': 'reasoning', 'text': 'private-live'},
        {..._summary, 'reasoning_kind': 'unknown'},
        {..._summary, 'block_id': 'ok', 'text': 'public-summary'},
      ],
    });
    expect(_search(data), isNot(contains('private-')));
    expect(_search(data), contains('public-summary'));
  });

  testWidgets('read access removes expanded tool details and search hits', (
    t,
  ) async {
    final pane = Pane();
    final input = {
      ...session([
        {'kind': 'user', 'cursor': '10', 'text': 'visible'},
        _tool,
      ]),
      'mode': 'continue',
      'liveTools': [
        {..._tool, 'callId': 'live'},
      ],
    };
    await pane.show(t, input);
    pane.reader.openSearch('private-output');
    await t.pumpAndSettle();
    expect(pane.reader.matchCount, 2);
    await pane.show(t, {...input, 'mode': 'read'});
    final data = pane.previous!;
    expect(text('visible'), findsOneWidget);
    expect(_steps(data).map((s) => s.callId), ['call', 'live']);
    expect(_search(data), isNot(contains('private-')));
    expect(_steps(data).every((s) => !s.hasDetail), isTrue);
    expect(pane.reader.searching, isFalse);
    pane.reader.openSearch('private-');
    await t.pumpAndSettle();
    expect(pane.reader.matchCount, 0);
    expect(t.takeException(), isNull);
  });

  test('a restricted block retires only its own live summary', () {
    final data = TimelineData.fromSnapshot({
      'host': 'codex',
      'rows': [
        {
          'kind': 'assistant',
          'messageId': 'm',
          'blocks': [
            {
              'kind': 'reasoning',
              'blockId': 'thought',
              'availability': 'restricted',
            },
            {
              'kind': 'reasoning',
              'blockId': 'ok',
              'availability': 'available',
              'text': 'public',
            },
          ],
        },
      ],
      'drafts': [
        _summary,
        {..._summary, 'block_id': 'new', 'text': 'public'},
      ],
    });
    expect(_search(data), isNot(contains('private-')));
    expect(_steps(data).where((s) => s.detail == 'public'), hasLength(2));
  });

  test('an access change cannot revive a withdrawn public summary', () {
    final value = {
      ...Hub().snapshots['binding-a']!,
      'drafts': [
        {..._summary, 'availability': 'restricted'},
      ],
      'running': true,
    };
    final one = SessionSnapshot(value);
    final limited = {
      ...value,
      'generation': 2,
      'mode': 'read',
      'drafts': [_summary],
    };
    expect(
      one.refresh(limited).value.toString(),
      isNot(contains('private-thought')),
    );
    final data = TimelineData.fromSnapshot(
      limited,
      previous: TimelineData.fromSnapshot(value),
    );
    expect(_search(data), isNot(contains('private-thought')));
  });

  test(
    'a restricted live summary cannot fall back to an earlier block or aggregate',
    () {
      final data = TimelineData.fromSnapshot({
        'rows': [
          {
            'kind': 'assistant',
            'reasoning': 'private-aggregate',
            'reasoningState': 'withdrawn',
          },
          {
            'kind': 'assistant',
            'messageId': 'message',
            'blocks': [
              {..._summary, 'blockId': 'thought'},
            ],
          },
        ],
        'drafts': [
          {..._summary, 'availability': 'restricted'},
          _summary,
        ],
      });
      expect(_search(data), isNot(contains('private-')));
    },
  );

  test(
    'a live restriction survives a replacement baseline and an older page',
    () {
      final source = {
        ...Hub().snapshots['binding-a']!,
        'cut': '12',
        'next': '12',
        'hasMore': true,
        'running': true,
        'live': {'epoch': 'one', 'after': '4'},
        'liveTools': [_tool],
      };
      final first = SessionSnapshot(source);
      final hidden = first.refresh({
        ...source,
        'generation': 2,
        'live': {'epoch': 'one', 'after': '5'},
        'liveTools': [_denied],
      });
      final replacement = hidden.refresh({
        ...source,
        'generation': 3,
        'live': {'epoch': 'two', 'after': '0'},
      });
      final expanded = replacement.prepend({
        'cut': '12',
        'hasMore': false,
        'rows': [
          _tool,
          {..._tool, 'callId': 'other', 'output': 'visible'},
        ],
      });
      final steps = _steps(TimelineData.fromSnapshot(expanded.value));
      expect(steps.map((s) => s.callId), ['call', 'other']);
      expect(steps.last.output, 'visible');
      expect(steps.first.searchable.join(), isNot(contains('private-')));
      expect(steps.first.hasDetail, isFalse);
      expect(
        objects(expanded.value['rows']).first.toString(),
        isNot(contains('private-')),
      );
      expect(
        objects(expanded.value['liveTools']).single.toString(),
        isNot(contains('private-')),
      );
    },
  );

  test(
    'a stale terminal update cannot move or replace a newer tool result',
    () {
      final data = TimelineData.fromSnapshot({
        'rows': [
          {..._tool, 'revision': '9007199254740994', 'output': 'correct'},
          {..._tool, 'revision': '9007199254740993', 'output': 'obsolete'},
        ],
        'liveTools': [
          {..._tool, 'revision': '2', 'output': 'old baseline'},
        ],
      });
      expect(_steps(data).single.output, 'correct');
      expect(_steps(data).single.cursor, '11');
    },
  );

  test(
    'an updated message does not leave its previous tool location linked',
    () {
      final data = TimelineData.fromSnapshot({
        'rows': [
          {
            'kind': 'assistant',
            'messageId': 'm',
            'revision': '1',
            'toolCalls': ['call'],
          },
          _tool,
          {
            'kind': 'assistant',
            'messageId': 'm',
            'revision': '2',
            'text': 'updated',
          },
        ],
      });
      expect(_steps(data).single.callId, 'call');
      expect((data.history.last as TimelineMessage).text, 'updated');
    },
  );
}
