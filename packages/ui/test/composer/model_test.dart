import 'dart:convert';
import 'dart:io' show File;

import 'package:flutter_test/flutter_test.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/composer/attachments.dart';
import 'package:rovewire_ui/src/composer/candidates.dart';
import 'package:rovewire_ui/src/composer/catalog.dart';
import 'package:rovewire_ui/src/composer/composer_data.dart';
import 'package:rovewire_ui/src/composer/interaction.dart';

import 'fixtures.dart';

ComposerData project(Json value) => ComposerData.fromSnapshot(value);
InteractionRequest request(Json item) =>
    project(session(pending: [item])).requests.single;

void main() {
  test(
    'R3 projection reads only declared operations and refuses a changed grant',
    () {
      final root = object(
        jsonDecode(File('test/fixtures/r3.json').readAsStringSync()),
      );
      final raw = object(root['session']);
      final data = project(raw);
      expect(data.sendMode, 'start');
      expect(data.hasCommand, isFalse);
      expect(data.candidateKinds, {CandidateKind.file});
      expect(data.settings.canSetModel, isFalse);
      expect(data.policy.visible, isFalse);
      expect(project({...raw, 'mode': 'read'}).sendMode, isNull);
      expect(project({...raw, 'mode': 'read'}).binding, isNot(data.binding));
      expect(
        project({...raw, 'shareId': 'other'}).binding,
        isNot(data.binding),
      );
      expect(
        project(
          session(
            operations: {
              'message.submit': {'enabled': false},
            },
            patch: {
              'features': ['message.submit'],
            },
          ),
        ).sendMode,
        isNull,
      );
    },
  );

  test(
    'running placements check the declared keyboard convention, turn and queue',
    () {
      ComposerData data(Json patch, [Json controls = const {}]) =>
          project(session(running: true, patch: patch, controls: controls));
      expect(data({}).sendMode, 'queue');
      expect(data({}).modifiedMode, 'steer');
      expect(
        data({
          'submitModes': ['queue', 'steer'],
        }).policy.visible,
        isTrue,
      );
      expect(data({'runningEnterMode': 'steer'}).sendMode, 'steer');
      expect(data({'runningEnterMode': 'steer'}).modifiedMode, 'queue');
      expect(
        data({'runningEnterMode': 'steer'}, {'can_steer': false}).sendMode,
        isNull,
      );
      expect(
        data({'runningEnterMode': 'steer', 'queueRevision': null}).modifiedMode,
        isNull,
      );
      expect(
        data({
          'queueStatus': 'unknown',
          'runningEnterMode': 'steer',
        }).modifiedMode,
        isNull,
      );
      expect(data({}, {'turn_id': null}).canCancel, isFalse);
      expect(data({}, {'turn_id': null}).modifiedMode, isNull);
      expect(data({}, {'active_attempt_id': null}).modifiedMode, isNull);
      expect(data({'occupancy': 'external_locked'}).sendMode, isNull);
      expect(
        project(session(patch: {'queueStatus': 'unknown'})).sendMode,
        isNull,
      );
      expect(
        project(
          session(
            patch: {
              'queue': [queued],
            },
          ),
        ).sendMode,
        isNull,
      );
      expect(data({}).submit('原文', 'steer', []), {
        'text': '原文',
        'mode': 'steer',
        'files': [],
        'attemptId': 'attempt-1',
        'acknowledgedQueueRevision': 'q1',
      });
    },
  );

  test('queue updates refuse hidden, inactive and withdrawn items', () {
    final patch = {
      'queue': [
        queued,
        {...queued, 'placement': 'next_step'},
      ],
    };
    final q = project(session(running: true, patch: patch));
    expect(q.queue.single.guide, isTrue);
    expect(q.queue.single.remove, isTrue);
    for (final status in ['inactive', 'restricted', 'unknown']) {
      final row = project(
        session(running: true, patch: {...patch, 'queueStatus': status}),
      ).queue.single;
      expect(row.remove || row.guide, isFalse);
    }
    expect(
      project(
        session(
          running: true,
          patch: patch,
          operations: {
            'queue.update': {'enabled': false},
          },
        ),
      ).queue.single.remove,
      isFalse,
    );
  });

  test(
    'only immutable resource IDs with valid transfer metadata can be sent',
    () {
      String? error(List<Json> entries, [Json patch = const {}]) => project(
        session(patch: patch),
      ).policy.errorFor(entries.map(ComposerAttachment.fromJson).toList());
      expect(error([file]), isNull);
      expect(error([file, file]), isNotNull);
      expect(
        error([
          {...file, 'availability': 'restricted'},
        ]),
        isNotNull,
      );
      expect(
        error([
          {...file, 'bytes': '-1'},
        ]),
        isNotNull,
      );
      expect(
        error([
          {...file, 'bytes': 8388609},
        ]),
        isNotNull,
      );
      expect(
        error([
          {...file, 'media_type': 'text/plain'},
        ]),
        isNotNull,
      );
      expect(
        error([
          for (var i = 0; i < 3; i++)
            {...file, 'bytes': 8388608, 'resource_id': 'f$i'},
        ]),
        isNotNull,
      );
      expect(
        error([
          for (var i = 0; i < 9; i++) {...file, 'resource_id': 'f$i'},
        ]),
        isNotNull,
      );
      final image = {...file, 'kind': 'image', 'media_type': 'image/png'};
      expect(error([image]), isNull);
      expect(error([image], {'imageInputDisabled': true}), isNotNull);
      expect(
        ComposerAttachment.fromJson({...file, 'name': 'a/b/\u202efoo'}).name,
        'foo',
      );
    },
  );

  test(
    'completion keeps suffixes and only replaces standalone slash names',
    () async {
      expect(Completion.match('a@b', 3), isNull);
      expect(Completion.match('/tool text', 3), isNull);
      final trigger = Completion.match('甲 @ro 后', 5)!;
      expect(trigger.query, 'ro');
      const item = Candidate(CandidateKind.file, 'routes.json', 'routes', '');
      expect(trigger.insert(item), (text: '甲 @routes.json  后', cursor: 15));
      expect(
        Completion.match(
          '@',
          1,
        )!.insert(const Candidate(CandidateKind.session, 'route', '', '')).text,
        'route ',
      );
      final result = await lookupCandidates(
        trigger,
        {CandidateKind.file, CandidateKind.session},
        {},
        (op, payload) async {
          if (payload['kind'] == 'session') throw StateError('unavailable');
          return {
            'supported': true,
            'candidates': [
              {'id': 'routes.json'},
            ],
          };
        },
      );
      expect(result.note, isNotEmpty);
      expect(result.items.single.id, 'routes.json');
    },
  );

  test('observed and deferred choices differ, model keys include provider', () {
    final data = project(
      session(
        patch: {
          'pendingSettings': {
            'model': {'provider_id': 'other', 'model_id': 'Atlas 3'},
            'effort': 'high',
            'presetId': 'read-only',
          },
        },
      ),
    ).settings;
    expect(data.model.provider, 'demo');
    expect(data.target.provider, 'other');
    expect(data.targetEffort, 'high');
    expect(data.effort, 'medium');
    expect(data.permissionName, '允许编辑工作区');
    expect(data.notice, contains('只读'));
    expect(
      data.observes(
        SettingChange(
          Directory.models,
          SettingOption.fromModel(atlas),
          'session',
        ),
      ),
      isFalse,
    );
    expect(
      CatalogPage.fromResponse(Directory.permissions, {
        'result': {
          'value': {...policy, 'current': 'other'},
        },
      }, data).changed,
      isTrue,
    );
  });

  test(
    'answer ownership includes turn, attempt, permission and current open revision',
    () {
      ComposerData pending(Json item, {Json patch = const {}}) =>
          project(session(running: true, pending: [item], patch: patch));
      final original = pending(approval).requests.single;
      expect(original.answerable, isTrue);
      expect(original.response({'decision': 'decline'}), {
        'decision': 'decline',
        'interactionId': 'read-route',
        'revision': 'r1',
      });
      expect(
        pending({...approval, 'revision': 'r2'}).requests.single.identity,
        isNot(original.identity),
      );
      expect(
        pending({...approval, 'attempt_id': 'old'}).requests.single.answerable,
        isFalse,
      );
      expect(
        pending({
          ...question,
          'attempt_id': 'old',
          'is_blocking': false,
        }).requests.single.answerable,
        isTrue,
      );
      expect(
        pending(
          approval,
          patch: {
            'summary': {'count': 0},
          },
        ).requests,
        isEmpty,
      );
      expect(
        pending(
          approval,
          patch: {
            'summary': {'count': 1, 'claimable': true},
          },
        ).requests.single.answerable,
        isFalse,
      );
      expect(pending({...approval, 'state': 'closed'}).requests, isEmpty);
      expect(request({...approval, 'revision': ''}).answerable, isFalse);
      expect(request({...approval, 'is_secret': true}).answerable, isFalse);
      expect(request({...approval, 'kind': 'unknown'}).answerable, isFalse);
    },
  );

  test(
    'unknown permission shapes and missing grants never become implicit approvals',
    () {
      InteractionRequest permissions(List<Json> grants) => request({
        ...approval,
        'kind': 'permissions',
        'scope': 'turn',
        'available_decisions': ['allow_once', 'allow_session', 'decline'],
        'permissions': grants,
      });
      const grant = {
        'id': 'files',
        'kind': 'filesystem',
        'display': '{"read":["/app/a"],"write":["/app/b"]}',
      };
      final item = permissions([
        grant,
        {'id': 'network', 'kind': 'network', 'display': '{"enabled":true}'},
      ]);
      expect(item.grants.first.detail, '读取 /app/a\n写入 /app/b');
      final draft = InteractionDraft(item);
      expect(draft.primary(item), isNull);
      draft.grants.select('files', true);
      expect(draft.primary(item), {
        'decision': 'allow_once',
        'grant_ids': ['files'],
      });
      draft.range.select('allow_session', false);
      expect(draft.primary(item), {
        'decision': 'allow_session',
        'grant_ids': ['files'],
      });
      expect(permissions([grant, grant]).answerable, isFalse);
      expect(
        permissions([
          {...grant, 'display': '{"read":["/x"],"other":true}'},
        ]).answerable,
        isFalse,
      );
      expect(permissions([]).answerable, isFalse);
    },
  );

  test(
    'denial rules retain their direction and require an explicit reversible choice',
    () {
      final item = request({
        ...approval,
        'kind': 'command_approval',
        'available_decisions': ['allow_rule', 'decline'],
        'rules': [
          {
            'id': 'rule',
            'kind': 'network',
            'action': 'deny',
            'display':
                '{"applyNetworkPolicyAmendment":{"network_policy_amendment":{"action":"deny","host":"example.test"}}}',
          },
        ],
      });
      final draft = InteractionDraft(item);
      expect(item.ranges.single.label, '添加阻止规则');
      expect(draft.primary(item), isNull);
      draft.range.select('rule/rule', true);
      expect(draft.primary(item), {
        'decision': 'allow_rule',
        'rule_id': 'rule',
      });
      draft.range.select('rule/rule', true);
      expect(draft.primary(item), isNull);
    },
  );

  test(
    'typed fields validate finite numbers and preserve false, order and optional omission',
    () {
      final item = request({
        ...approval,
        'kind': 'elicitation',
        'form': {
          'message': '请提供信息',
          'mode': 'form',
          'fields': [
            {
              'id': 'n',
              'label': '数量',
              'type': 'integer',
              'required': true,
              'min': 1,
              'max': 3,
            },
            {'id': 'b', 'label': '开关', 'type': 'boolean', 'required': true},
            {'id': 's', 'label': '说明', 'type': 'string', 'required': false},
            {
              'id': 'm',
              'label': '范围',
              'type': 'multi_enum',
              'required': true,
              'choices': [
                {'id': 'a', 'label': 'A'},
                {'id': 'b', 'label': 'B'},
              ],
            },
          ],
        },
      });
      final draft = InteractionDraft(item);
      draft.field('b').select('false', false);
      draft.field('m')
        ..select('b', true)
        ..select('a', true);
      for (final invalid in ['1.1', 'NaN', '1e309', '4', '0', '0x2', '']) {
        draft.field('n').text = invalid;
        expect(draft.primary(item), isNull);
      }
      draft.field('n').text = '2';
      expect(draft.primary(item), {
        'decision': 'allow_once',
        'fields': {
          'n': 2,
          'b': false,
          'm': ['a', 'b'],
        },
      });
    },
  );
}
