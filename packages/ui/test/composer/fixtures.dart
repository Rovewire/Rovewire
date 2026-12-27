import 'package:rovewire_ui/src/core/json.dart';

Json session({
  String key = 'session',
  String mode = 'continue',
  bool running = false,
  List<Json> pending = const [],
  Json controls = const {},
  Json operations = const {},
  Json patch = const {},
}) => {
  'key': key,
  'bindingId': key,
  'sessionId': 'history-$key',
  'workspaceId': 'workspace',
  'hostRef': 'local',
  'host': 'codex',
  'epoch': '1',
  'viewId': 'view-$key',
  'mode': mode,
  'running': running,
  'occupancy': running ? 'managed_active' : 'detached_idle',
  'submitModes': ['start', 'queue', 'steer'],
  'controls': {
    'can_submit': !running,
    'can_respond': pending.isNotEmpty,
    'can_cancel': running,
    'can_steer': running,
    if (running) ...{'turn_id': 't-1', 'active_attempt_id': 'attempt-1'},
    ...controls,
  },
  'capabilities': {
    'files': true,
    'commands': true,
    'operations': {
      for (final name in [
        'attempt.cancel',
        'interaction.read',
        'interaction.respond',
        'command.invoke',
        'model.list',
        'model.select',
        'reasoning.select',
        'permission.list',
        'permission.select',
      ])
        name: {
          'enabled': true,
          'scopes': ['session'],
        },
      'input.candidates': {
        'enabled': true,
        'kinds': ['file', 'command'],
      },
      'message.submit': {
        'enabled': true,
        'modes': ['start', 'queue', 'steer'],
        'placements': [
          {'mode': 'start'},
          {'mode': 'queue', 'requires_queue_revision': true},
          {'mode': 'steer', 'requires_turn': true},
        ],
      },
      'queue.update': {
        'enabled': true,
        'modes': ['remove', 'steer'],
      },
      ...operations,
    },
  },
  'queue': <Json>[],
  if (running) 'queueRevision': 'q1',
  'summary': {
    'count': pending.length,
    'kinds': pending.map((item) => item['kind']).toSet().toList(),
  },
  'pending': pending,
  'attachmentPolicy': {'files': true, 'images': true, 'fileBytes': 8388608},
  'permissions': policy,
  'model': atlas,
  'thinkingLevel': 'medium',
  'scopeEffect': 'session',
  ...patch,
};

const Json policy = {
  'current': 'workspace-write',
  'live': true,
  'items': [
    {'id': 'read-only', 'label': '只读', 'selectable': true},
    {'id': 'workspace-write', 'label': '允许编辑工作区', 'selectable': true},
    {'id': 'full-access', 'label': '完全访问', 'selectable': false},
  ],
};
const Json atlas = {
  'provider_id': 'demo',
  'model_id': 'Atlas 3',
  'available': true,
  'efforts': ['low', 'medium', 'high'],
};
const Json file = {
  'name': 'routes.json',
  'resource_id': 'upload-a',
  'kind': 'file',
  'media_type': 'application/octet-stream',
  'bytes': '10',
};
const Json accepted = {
  'status': 'ok',
  'result': {
    'receipt': {'state': 'accepted', 'effect': 'admitted'},
  },
};
const Json approval = {
  'interaction_id': 'read-route',
  'revision': 'r1',
  'kind': 'approval',
  'is_blocking': true,
  'state': 'open',
  'prompt': '允许读取工作区中的 routes.json 吗？',
  'scope': 'once',
  'available_decisions': ['allow_once', 'decline'],
};
const Json question = {
  'interaction_id': 'ask',
  'revision': 'v2',
  'kind': 'question',
  'state': 'open',
  'is_blocking': true,
  'questions': [
    {
      'id': 'parts',
      'text': '保留哪些内容？',
      'multiple': true,
      'allow_custom': true,
      'options': [
        {'id': 'a', 'label': '代码'},
        {'id': 'b', 'label': '说明'},
      ],
    },
    {'id': 'note', 'text': '需要补充什么？', 'options': [], 'allow_custom': true},
  ],
};
const Json queued = {
  'queue_id': 'item',
  'placement': 'next_turn',
  'content': [
    {'type': 'text', 'text': '继续查看'},
  ],
};
