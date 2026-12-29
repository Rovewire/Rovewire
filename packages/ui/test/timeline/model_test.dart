import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/timeline/model.dart';

TimelineData project(List<Json> rows, [Json extra = const {}]) =>
    TimelineData.fromSnapshot({'key': 's', 'rows': rows, ...extra});

void main() {
  test(
    'programs keep separate child results and stop flowing on terminal records',
    () {
      const program = <String, dynamic>{
        'kind': 'tool',
        'callId': 'p',
        'name': 'run_code',
        'status': 'running',
        'argumentsState': 'available',
        'arguments': {'description': '核对两份记录', 'code': '...'},
      };
      const a = <String, dynamic>{
        'kind': 'tool',
        'callId': 'a',
        'parentCallId': 'p',
        'rootCallId': 'p',
        'name': 'read',
        'status': 'running',
        'argumentsState': 'available',
        'arguments': {'path': 'one.md'},
      };
      final b = {
        ...a,
        'callId': 'b',
        'arguments': {'path': 'two.md'},
      };
      final rows = [program, a, b];
      final active =
          project(rows, {'running': true}).history.single as TimelineGroup;
      expect(active.steps.map((s) => s.summary), [
        '执行代码 · 核对两份记录',
        'read · one.md',
        'read · two.md',
      ]);
      expect(active.steps.every((s) => s.flowing && s.output.isEmpty), isTrue);
      final done = project(
        [
          ...rows,
          {...b, 'status': 'failed', 'output': 'missing'},
          {...a, 'status': 'completed', 'output': 'first'},
          {...program, 'status': 'completed', 'output': 'handled'},
        ],
        {
          'liveTools': [
            {'callId': 'p', 'status': 'proposed', 'name': 'run_code'},
          ],
        },
      );
      expect(done.live, isEmpty);
      final group = done.history.single as TimelineGroup;
      expect(group.summary, '1 次代码执行 · 2 次读取');
      expect(group.steps.map((s) => s.output), ['handled', 'first', 'missing']);
      expect(group.steps.map((s) => s.status), [
        'completed',
        'completed',
        'failed',
      ]);
      expect(group.steps.last.parentId, group.steps.first.executionId);
      expect(group.steps[1].rootId, group.steps.first.executionId);
      expect(group.hasError, isTrue);
      expect(group.steps.any((s) => s.flowing), isFalse);
      final end = project(
        [
          a,
          {
            'kind': 'tool',
            'callId': 'a',
            'name': 'tool',
            'phase': 'end',
            'status': 'unknown',
          },
        ],
        {
          'liveTools': [
            {'callId': 'a', 'name': 'read', 'status': 'running'},
          ],
        },
      );
      final step = (end.history.single as TimelineGroup).steps.single;
      expect(step.status, 'unknown');
      expect(step.flowing, isFalse);
      expect(step.parentId, 'p');
      expect(step.summary, 'read · one.md');
    },
  );

  test('tool ancestry cannot link to a reused ID from a different attempt', () {
    final group =
        project([
              {
                'kind': 'tool',
                'callId': 'root',
                'attemptId': '1',
                'name': 'run_code',
                'status': 'completed',
              },
              {
                'kind': 'tool',
                'callId': 'child',
                'attemptId': '2',
                'name': 'read',
                'status': 'cancelled',
                'parentCallId': 'root',
                'rootCallId': 'root',
              },
            ]).history.single
            as TimelineGroup;
    expect(group.steps.last.parentId, isNot(group.steps.first.executionId));
    expect(group.steps.last.error, isFalse);
    expect(group.steps.last.flowing, isFalse);
  });
  test(
    'late visibility changes update cached calls without restoring filtered details',
    () {
      final raw = <Json>[
        {
          'kind': 'tool',
          'cursor': '41',
          'callId': 't',
          'name': 'read',
          'status': 'running',
          'argumentsState': 'available',
          'arguments': 'demo.txt',
        },
      ];
      const end = {
        'callId': 't',
        'status': 'completed',
        'availability': 'available',
        'output': 'demo output',
        'durationMs': 56,
        'exitCode': 7,
      };
      TimelineData next(List<Json> live, [TimelineData? previous]) =>
          TimelineData.fromSnapshot({
            'key': 's',
            'rows': raw,
            'liveTools': live,
          }, previous: previous);
      final first = next([end]);
      TimelineStep step(TimelineData d) =>
          (d.history.single as TimelineGroup).steps.single;
      expect(step(first).argsFormatted, contains('demo.txt'));
      expect(step(first).output, 'demo output');
      expect(step(first).note, contains('退出码 7'));
      expect(step(first).durationMs, 56);
      expect(
        next([
          {...end},
        ], first).history,
        same(first.history),
      );
      final filtered = next([
        end,
        {
          'callId': 't',
          'status': 'running',
          'argumentsState': 'restricted',
          'availability': 'restricted',
        },
        end,
      ], first);
      expect(step(filtered).argsRestricted, isTrue);
      expect(step(filtered).outputRestricted, isTrue);
      expect(step(filtered).searchable.join(), isNot(contains('demo')));
      expect(step(filtered).note, isEmpty);
    },
  );
  test(
    'unfinished tools cannot publish a provisional result, even via search',
    () {
      for (final status in [
        'pending',
        'running',
        'proposed',
        'awaiting',
        'queued',
        'awaiting_approval',
      ]) {
        final data = project(
          [
            {
              'kind': 'tool',
              'cursor': '1',
              'name': 'read',
              'status': status,
              'argumentsState': 'available',
              'arguments': {'filePath': 'index.html'},
              'availability': 'available',
              'output': 'premature',
              'error': 'premature',
              'details': {'diff': 'premature'},
            },
          ],
          {'running': true},
        );
        final step = (data.history.single as TimelineGroup).steps.single;
        expect(step.flowing, status != 'awaiting_approval');
        expect(step.argsFormatted, contains('index.html'));
        expect(step.searchable.join(), isNot(contains('premature')));
        expect(step.outputRestricted, isFalse);
      }
    },
  );
  test(
    'summary, tool, repeated summary and answer keep native order during live and replay',
    () {
      const available = {
        'kind': 'reasoning',
        'text': '核对文件',
        'availability': 'available',
      };
      const first = {...available, 'block_id': 'a', 'order': '0'};
      const second = {...available, 'block_id': 'b', 'order': '2'};
      final stream = project([], {
        'host': 'codex',
        'running': true,
        'drafts': [
          first,
          second,
          {'order': '3', 'kind': 'text', 'text': '已完成'},
        ],
        'liveTools': [
          {'order': '1', 'callId': 'r', 'name': 'read', 'status': 'completed'},
        ],
      });
      expect(
        stream.live.whereType<TimelineGroup>().map((g) => g.steps.single.name),
        ['思考摘要', 'read', '思考摘要'],
      );
      expect((stream.live.last as TimelineMessage).text, '已完成');
      final replay = project(
        [
          {
            'kind': 'assistant',
            'messageId': 'a',
            'reasoningState': 'restricted',
            'blocks': [
              {...available, 'blockId': 'a'},
              {'kind': 'tool', 'callId': 'r'},
              {
                'kind': 'reasoning',
                'availability': 'restricted',
                'text': 'private',
              },
              {'kind': 'reasoning', 'availability': 'not_recorded'},
            ],
          },
          {
            'kind': 'tool',
            'callId': 'r',
            'name': 'read',
            'status': 'completed',
            'argumentsState': 'available',
            'arguments': '{"filePath":"index.html"}',
            'durationMs': '27',
          },
        ],
        {
          'host': 'codex',
          'running': true,
          'drafts': [first, second],
        },
      );
      final steps = (replay.history.single as TimelineGroup).steps;
      expect(steps.map((s) => s.detail), ['核对文件', '', '']);
      expect(steps.first.name, '思考摘要');
      expect(steps[1].durationMs, 27);
      expect(steps[1].argsFormatted, contains('index.html'));
      expect(steps[1].unavailable, isEmpty);
      expect(steps.last.hasDetail, isFalse);
      expect((replay.live.single as TimelineGroup).steps.single.detail, '核对文件');
    },
  );

  test(
    'immutable rows reuse the projection across equal non-empty commands',
    () {
      final rows = <Json>[
        for (int i = 0; i < 3213; i++)
          {
            'kind': i.isEven ? 'user' : 'assistant',
            'text': 'entry $i',
            'cursor': '${i + 1}',
          },
      ];
      const cmd = <String, dynamic>{
        'requestId': 'r1',
        'cursor': '3214',
        'name': 'plan',
        'status': 'accepted',
        'arguments': 'outline',
        'argumentsState': 'available',
      };
      TimelineData next(
        TimelineData? previous,
        List<Json> commands, [
        int i = 0,
      ]) => TimelineData.fromSnapshot({
        'key': 'a',
        'rows': rows,
        'commands': commands,
        'running': true,
        'drafts': [
          {'kind': 'agent', 'text': 'response $i'},
        ],
      }, previous: previous);
      final first = next(null, [cmd]);
      var prior = first;
      for (int i = 1; i <= 25; i++) {
        final current = next(prior, [
          {...cmd},
        ], i);
        expect(current.history, same(first.history));
        expect(current.turns, same(first.turns));
        expect((current.live.last as TimelineMessage).text, 'response $i');
        prior = current;
      }
      for (final change in <Json>[
        {'requestId': 'r2'},
        {'cursor': '4000'},
        {'status': 'failed'},
        {'name': 'other'},
        {'arguments': 'new'},
        {'restricted': true},
        {'arguments_state': 'restricted'},
      ]) {
        final current = next(first, [
          {...cmd, ...change},
        ]);
        expect(current.history, isNot(same(first.history)));
        if (change.containsKey('restricted') ||
            change.containsKey('arguments_state')) {
          expect(
            (current.history.last as TimelineGroup).steps.last.detail,
            isEmpty,
          );
        }
      }
      expect(next(first, []).history, isNot(same(first.history)));
      expect(
        next(first, [
          cmd,
          {...cmd, 'requestId': 'r2'},
        ]).history,
        isNot(same(first.history)),
      );
    },
  );

  test(
    'available resources preserve original metadata, but not raw bytes or grants',
    () {
      for (final typeKey in ['media_type', 'mediaType']) {
        for (final bytes in <Object>[0, 183, '183']) {
          final meta = <String, dynamic>{
            'resourceId': 'r',
            'filename': '地图.png',
            'type': 'image',
            'availability': 'available',
            'bytes': bytes,
            typeKey: 'image/png',
            'sha256': 'a' * 64,
          };
          final data = project(
            [
              {
                'kind': 'assistant',
                'media': [
                  {
                    ...meta,
                    'grant': 'private',
                    'content': [1, 2, 3],
                  },
                  {...meta, 'availability': 'restricted'},
                ],
              },
            ],
            {
              'features': ['resource.read'],
            },
          );
          final media = (data.history.single as TimelineMessage).media;
          expect(media.first.name, '地图.png');
          expect(media.first.toJson(), meta);
          expect(media.first.canOpen, isTrue);
          expect(media.last.toJson(), {
            'type': 'image',
            'availability': 'restricted',
          });
          expect(media.last.canOpen, isFalse);
        }
      }
    },
  );
  test(
    'block order, cross-page terminal tool, adjacent fence and deduplication',
    () {
      const start = {
        'kind': 'tool',
        'callId': 'read',
        'status': 'running',
        'name': 'bash',
        'arguments': '{"command":"pwd"}',
        'argumentsState': 'available',
      };
      const end = {
        'kind': 'tool',
        'callId': 'read',
        'name': 'tool',
        'status': 'completed',
        'argumentsState': 'not_recorded',
        'availability': 'available',
        'output': '  src\n \n',
      };
      const body = {
        'kind': 'assistant',
        'cursor': '12',
        'messageId': 'reply',
        'blocks': [
          {'kind': 'text', 'text': '前'},
          {'kind': 'tool', 'callId': 'read'},
          {'kind': 'text', 'text': '```dart\n'},
          {'kind': 'text', 'text': '1\n```'},
          {'kind': 'image', 'resourceId': 'm'},
        ],
        'media': [
          {'resourceId': 'm'},
        ],
        'toolCalls': ['read', 'late'],
      };
      for (final input in [
        [start, end],
        [end, start],
      ]) {
        final data = project([
          input.first,
          body,
          input.last,
          body,
          {
            'kind': 'tool',
            'name': 'grep',
            'status': 'completed',
            'callId': 'late',
          },
        ]);
        expect(data.history.whereType<TimelineMessage>().map((m) => m.text), [
          '前',
          '```dart\n1\n```',
          '',
        ]);
        expect(
          data.history.whereType<TimelineMessage>().expand((m) => m.media),
          hasLength(1),
        );
        final step = (data.history[1] as TimelineGroup).steps.single;
        expect(step.status, 'completed');
        expect(step.commandOnly, isTrue);
        expect(step.commandLine, 'pwd');
        expect(step.output, '  src\n \n');
        expect(
          (data.history.last as TimelineGroup).steps.single.kind,
          'search',
        );
      }
    },
  );
  test(
    'public message revision, shared cursor and change aliases stay independent',
    () {
      final data = project(
        [
          {
            'kind': 'event',
            'cursor': '3',
            'eventKey': 'workspace.changes',
            'value': {'seq': 'turn-a'},
          },
          {
            'kind': 'assistant',
            'cursor': '4',
            'messageId': 'm',
            'revision': '3',
            'text': 'new',
          },
          {
            'kind': 'tool',
            'cursor': '4',
            'callId': 't',
            'name': 'read',
            'status': 'completed',
          },
          {
            'kind': 'assistant',
            'cursor': '5',
            'messageId': 'm',
            'revision': '1',
            'text': 'old',
          },
          {
            'kind': 'event',
            'cursor': '6',
            'eventKey': 'workspace.changes',
            'value': {'seq': 'turn-a'},
          },
        ],
        {
          'features': ['changes.summary'],
        },
      );
      expect(data.history, hasLength(3));
      expect((data.history.first as TimelineMessage).text, 'new');
      expect((data.history.last as TimelineChange).previousCursors, ['3']);
      expect(data.history.last.cursor, '6');
    },
  );
  test(
    'authorized fields remain independent and private answers stay out of search',
    () {
      final data = project([
        {
          'kind': 'tool',
          'name': 'read',
          'callId': 'a',
          'status': 'completed',
          'argumentsState': 'available',
          'arguments': {'path': 'public.txt'},
          'availability': 'restricted',
          'restricted': true,
          'output': 'private',
          'error': 'private',
        },
        {
          'kind': 'tool',
          'name': 'read',
          'callId': 'b',
          'status': 'failed',
          'argumentsState': 'restricted',
          'arguments': 'private',
          'availability': 'available',
          'output': 'hello',
          'error': {'code': 3, 'name': 'exit', 'reason': 'fail'},
          'details': {'diff': '  ', 'patch': '+foo\n', 'firstChangedLine': '3'},
        },
        {
          'kind': 'assistant',
          'reasoning': 'private',
          'reasoningState': 'restricted',
        },
        {
          'kind': 'event',
          'eventKey': 'interaction.history',
          'value': {
            'kind': 'approval',
            'decision': 'decline',
            'answer': 'private',
          },
        },
        {
          'kind': 'event',
          'eventKey': 'command',
          'value': {'is_secret': true, 'command': 'private'},
        },
      ]);
      final group = data.history.single as TimelineGroup;
      expect(
        group.steps.expand((s) => s.searchable).join(),
        isNot(contains('private')),
      );
      expect(group.steps.first.argsFormatted, contains('public.txt'));
      expect(group.steps.first.outputRestricted, isTrue);
      expect(group.steps[1].errorText, '[3] exit: fail');
      expect(group.steps[1].diff, '+foo\n');
      expect(group.steps[2].hasDetail, isFalse);
      expect(group.steps[3].summary, '操作授权 · 已拒绝');
      expect(group.autoCollapsed, isFalse);
    },
  );
  test(
    'live progress does not reopen a terminal tool or duplicate a committed thought',
    () {
      final data = project(
        [
          {'kind': 'assistant', 'reasoning': 'done', 'text': 'reply'},
          {
            'kind': 'tool',
            'callId': 'a',
            'status': 'completed',
            'name': 'bash',
          },
        ],
        {
          'running': true,
          'liveTools': [
            {'callId': 'a', 'status': 'running'},
            {
              'callId': 'b',
              'status': 'failed',
              'name': 'read',
              'output': 'private',
            },
            {'callId': 'b', 'status': 'running', 'name': 'read'},
          ],
          'drafts': [
            {'kind': 'reasoning', 'text': 'done'},
            {'kind': 'reasoning', 'text': 'restricted'},
            {'kind': 'text', 'availability': 'not_recorded', 'text': 'private'},
            {'kind': 'agent', 'text': 'reply', 'truncated': true},
          ],
        },
      );
      expect(
        (data.history.last as TimelineGroup).steps.single.status,
        'completed',
      );
      expect((data.live.first as TimelineGroup).steps.single.status, 'failed');
      expect((data.live.first as TimelineGroup).steps.single.output, isEmpty);
      expect((data.live.last as TimelineNotice).text, contains('部分'));
    },
  );
  test(
    'turn failures require an adjacent matching attempt, including 64-bit cursors',
    () {
      const gap = {
        'kind': 'gap',
        'cursor': '9007199254740993',
        'failureTurnId': 't',
        'attemptId': 'a',
        'code': 'authentication',
      };
      const turn = {
        'kind': 'turn',
        'cursor': '9007199254740994',
        'turnId': 't',
        'attemptId': 'a',
        'status': 'failed',
      };
      expect(
        (project([gap, turn]).history.single as TimelineNotice).text,
        contains('账号'),
      );
      expect(
        (project([
                  gap,
                  {...turn, 'attemptId': 'x'},
                ]).history.single
                as TimelineNotice)
            .text,
        '本轮执行失败。',
      );
      expect(
        project([
          gap,
          turn,
          {...turn, 'status': 'completed'},
        ]).history,
        isEmpty,
      );
    },
  );
  test(
    'immutable history reuse stops at permission, view or live tool boundaries',
    () {
      final raw = <Json>[
        {'kind': 'user', 'text': 'start'},
      ];
      final first = project(raw);
      TimelineData again(Json extra) => TimelineData.fromSnapshot({
        'key': 's',
        'rows': raw,
        ...extra,
      }, previous: first);
      expect(
        again({
          'drafts': [
            {'kind': 'agent', 'text': 'live'},
          ],
        }).history,
        same(first.history),
      );
      for (final extra in <Json>[
        {'viewId': 'v'},
        {
          'permissions': {'current': 'p'},
        },
        {'deviceId': 'b'},
        {
          'liveTools': [
            {'callId': 't'},
          ],
        },
      ]) {
        expect(again(extra).history, isNot(same(first.history)));
      }
    },
  );
  test('unreadable media and disabled operations cannot be activated', () {
    final data = project(
      [
        {
          'kind': 'user',
          'media': [
            {
              'resourceId': 'id',
              'availability': 'restricted',
              'name': 'private',
            },
          ],
        },
        {
          'kind': 'event',
          'eventKey': 'workspace.changes',
          'value': {'seq': 't'},
        },
      ],
      {
        'features': ['changes.summary', 'resource.read'],
        'capabilities': {
          'operations': {
            'changes.summary': {'enabled': false},
          },
        },
      },
    );
    final media = (data.history.single as TimelineMessage).media.single;
    expect(media.canOpen, isFalse);
    expect(media.resourceId, isEmpty);
    expect(media.toJson().toString(), isNot(contains('private')));
  });
  test(
    'only granted and current jobs, safe turn excerpts and queued steering survive',
    () {
      final snapshot = <String, dynamic>{
        'key': 's',
        'rows': [
          {'kind': 'user', 'text': 'prompt'},
          {
            'kind': 'assistant',
            'reasoning': 'private',
            'text': 'a' * 179 + '😀b',
          },
        ],
        'queue': [
          {'placement': 'next_step', 'queue_id': 'q', 'text': 'guide'},
        ],
        'features': ['job.list', 'queue.update'],
      };
      final tasks = <String, dynamic>{
        'key': 's',
        'jobs': [
          {'kind': 'build', 'state': 'stopping', 'job_id': 'hidden'},
        ],
      };
      final data = TimelineData.fromSnapshot(snapshot, backgroundTasks: tasks);
      expect(data.turns.single.reply, '${'a' * 179}…');
      expect(data.live.first, isA<TimelineTask>());
      expect((data.live.last as TimelineMessage).queueId, 'q');
      expect(
        TimelineData.fromSnapshot(
          snapshot,
          backgroundTasks: {...tasks, 'key': 'other'},
        ).live,
        hasLength(1),
      );
    },
  );
}
