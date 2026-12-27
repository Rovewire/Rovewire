import '../core/channel.dart' show ClientFailure;
import '../core/identity.dart' show SessionSnapshot, SessionTarget;
import '../core/json.dart';
import '../timeline/markdown.dart' show FileReference;
import 'files.dart' show validFilePath, fileSize;

typedef WorkspaceAction = Future<Json> Function(String op, Json payload);

enum WorkspaceTab { files, context, changes }

class WorkspaceLocation {
  const WorkspaceLocation({
    this.cursor = '',
    this.seq = '',
    this.fileIndex,
    this.destination = '',
  });
  final String cursor, seq, destination;
  final int? fileIndex;
}

typedef ChangePointer = ({String seq, String cursor});

enum ContextKind {
  agent,
  job,
  plan,
  device,
  folder,
  model,
  mode,
  diagnostic,
  queue,
  request,
  file,
  image,
  video,
  audio,
  reference,
}

class ContextEntry {
  const ContextEntry(
    this.kind,
    this.name, {
    this.meta = '',
    this.detail = '',
    this.state = '',
    this.location,
    this.media,
  });
  final ContextKind kind;
  final String name, meta, detail, state;
  final WorkspaceLocation? location;
  final Json? media;
}

enum ContextGroupKind { work, details, sources, outputs }

class ContextGroup {
  const ContextGroup(
    this.label,
    this.entries, {
    this.meta = '',
    this.kind = ContextGroupKind.work,
    this.compactFrom = 0,
    this.compactCount,
  });
  final String label, meta;
  final List<ContextEntry> entries;
  final ContextGroupKind kind;
  final int compactFrom;
  final int? compactCount;
}

/// Immutable affordances for a *currently subscribed* snapshot. No paths in
/// messages, file candidates, or attachment permissions can grant browsing.
class WorkspaceData {
  // A quick test for the optional rail. Do not scan transcript rows, collect
  // file references or build the full workspace model for an empty summary.
  static bool suggestsSummary(SessionSnapshot session, Json? tasks) {
    final plan = object(session.value['plan']);
    if (_visible(plan) && _plan(plan['items']).isNotEmpty) return true;
    if (tasks?['key'] != session.key) return false;
    return session.supports('agent.list') && _tasks(tasks, true).isNotEmpty ||
        session.supports('job.list') && _tasks(tasks, false).isNotEmpty;
  }

  WorkspaceData._(
    this.scope,
    this.label,
    this.online,
    this.canRead,
    this.canBrowse,
    this.canDiff,
    this.changes,
    this.groups,
    this._target,
  );
  final Object scope;
  final String label;
  final bool online, canRead, canBrowse, canDiff;
  final List<ChangePointer> changes;
  final List<ContextGroup> groups;
  final SessionTarget _target;
  Json request(Json input) => {
    ...input,
    'sessionId': _target.sessionId,
    'hostRef': _target.hostRef,
    'workspaceId': _target.workspaceId,
  };

  factory WorkspaceData.fromSnapshot(
    Json session,
    Json workspace, {
    Json? status,
    bool online = true,
    String instance = '',
    Json? backgroundTasks,
    List<Json> inbox = const [],
  }) {
    final target = SessionTarget(session);
    final localDirectory = target.remote
        ? null
        : objects(
            object(status?['connections'])['directories'],
          ).where((d) => d['id'] == target.workspaceId).firstOrNull;
    final service = string(status?['instance'], instance);
    final connected =
        online &&
        session['offline'] != true &&
        workspace['offline'] != true &&
        localDirectory?['offline'] != true &&
        status?['ready'] != false &&
        const {
          '',
          'ready',
        }.contains(string(object(status?['gateway'])['state'])) &&
        (status == null || service.isNotEmpty && target.trustedBy(status));
    final readable =
        connected &&
        target.valid &&
        target.sameSpace(workspace) &&
        target.key.isNotEmpty &&
        session['key'] == target.key &&
        session['bindingId'] == target.key &&
        target.sessionId.isNotEmpty &&
        const {'read', 'continue'}.contains(session['mode']) &&
        _visible(session) &&
        _visible(workspace) &&
        workspace['canRead'] == true &&
        (!target.remote || status != null);
    final browse =
        readable &&
        workspace['canBrowseFiles'] == true &&
        (string(localDirectory?['path']).isEmpty ||
            localDirectory?['path'] == workspace['path']);
    final ops = object(object(session['capabilities'])['operations']);
    bool supports(String op) {
      final flag = object(ops[op])['enabled'];
      return readable &&
          (flag is bool ? flag : strings(session['features']).contains(op));
    }

    final summaries = supports('changes.summary');
    final diffs = summaries && supports('changes.diff');
    final resources = supports('resource.read');
    final agents = supports('agent.list');
    final jobs = supports('job.list');
    final scope = (
      service,
      target.host,
      target.hostRef,
      target.workspaceId,
      target.deviceId,
      target.agentId,
      target.shareId,
      target.key,
      target.sessionId,
      target.handle,
      string(workspace['path']),
      session['epoch'],
      session['viewId'],
      session['mode'],
      object(session['permissions'])['current'],
      connected,
      readable,
      browse,
      summaries,
      diffs,
      agents,
      jobs,
      resources,
    );
    final label = string(workspace['label']).trim();
    final name = label.isEmpty || label == target.workspaceId ? '工作区' : label;
    if (!readable)
      return WorkspaceData._(
        scope,
        '工作区',
        connected,
        false,
        false,
        false,
        const [],
        const [],
        target,
      );
    final tasks = backgroundTasks?['key'] == target.key
        ? backgroundTasks
        : null;
    final groups = <ContextGroup>[
      if (agents) ..._tasks(tasks, true),
      if (jobs) ..._tasks(tasks, false),
      if (_visible(object(session['plan'])))
        ..._plan(object(session['plan'])['items']),
    ];
    if (groups.isEmpty) {
      final host = object(
        object(status?['agents'] ?? status?['hosts'])[target.host],
      );
      groups.add(_details(session, name, string(host['label'], target.host)));
    }
    final changes = <String, ChangePointer>{};
    final sources = <ContextEntry>[], outputs = <ContextEntry>[];
    final seen = <String>{}, refs = <String>{};
    final files = {
      for (final f in inbox)
        if (_visible(f)) string(f['resource_id']): f,
    };
    for (final row in objects(session['rows']).reversed) {
      final cursor = _id(row['cursor']);
      final value = object(row['value']);
      if (row['kind'] == 'event' &&
          row['eventKey'] == 'workspace.changes' &&
          summaries) {
        final seq = _id(value['seq'] ?? row['cursor']);
        if (seq.isNotEmpty &&
            seen.add('change:$seq') &&
            _visible(row) &&
            _visible(value)) {
          changes[seq] = (seq: seq, cursor: cursor);
        }
      }
      if (row['kind'] != 'assistant' && row['kind'] != 'user') continue;
      final visible = _visible(row);
      final text = string(row['text']);
      final hasReferences = visible && text.contains('[rovewire-ref:');
      if (row['media'] == null && !hasReferences) continue;
      final location = cursor.isEmpty
          ? null
          : WorkspaceLocation(cursor: cursor);
      for (final media in objects(row['media'])) {
        final id = string(media['resourceId']);
        if (id.isEmpty ||
            !seen.add('media:$id') ||
            !visible ||
            media['availability'] != 'available' ||
            !_visible(media))
          continue;
        final entry = _media(media, files[id], location, resources);
        if (entry != null)
          (row['kind'] == 'assistant' ? outputs : sources).add(entry);
      }
      if (!hasReferences) continue;
      for (final hit in _reference.allMatches(text)) {
        final ref = FileReference.parse(hit[1]!);
        if (ref == null || !validFilePath(ref.path) || !refs.add(ref.path))
          continue;
        final path = ref.path;
        final line = ref.caption.split(':').skip(1).join(':');
        sources.add(
          ContextEntry(
            ContextKind.reference,
            path.split('/').last,
            detail: path,
            meta: line,
            location: location,
          ),
        );
      }
    }
    for (final (title, items, kind) in [
      ('输出内容', outputs, ContextGroupKind.outputs),
      ('附件与引用', sources, ContextGroupKind.sources),
    ]) {
      if (items.isNotEmpty)
        groups.add(
          ContextGroup(
            title,
            List.unmodifiable(items),
            meta: '${items.length}',
            kind: kind,
            compactCount: 3,
          ),
        );
    }
    return WorkspaceData._(
      scope,
      name,
      connected,
      readable,
      browse,
      diffs,
      List.unmodifiable(changes.values),
      List.unmodifiable(groups),
      target,
    );
  }
}

String _id(Object? value) => value is int ? '$value' : string(value);
bool _visible(Json row) =>
    row['restricted'] != true &&
    row['unavailable'] != true &&
    (row['availability'] == null || row['availability'] == 'available');
final _reference = RegExp(r'\[rovewire-ref:([^\]\r\n]{1,2048})\]');

ContextEntry? _media(
  Json item,
  Json? local,
  WorkspaceLocation? location,
  bool allowed,
) {
  final kind = string(item['type']);
  const types = {
    'file': (ContextKind.file, '文件'),
    'image': (ContextKind.image, '图片'),
    'audio': (ContextKind.audio, '音频'),
    'video': (ContextKind.video, '视频'),
  };
  final type = types[kind];
  if (type == null) return null;
  final matched =
      local != null &&
      local['kind'] == kind &&
      (item['sha256'] == null || item['sha256'] == local['sha256']) &&
      (item['bytes'] == null || item['bytes'] == local['bytes']);
  final details = matched ? local : item;
  final name = string(details['name'] ?? details['filename'])
      .split(RegExp(r'[/\\]'))
      .last
      .replaceAll(RegExp(r'[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]'), '')
      .trim();
  final size = int.tryParse(_id(details['bytes']));
  return ContextEntry(
    type.$1,
    name.isEmpty ? type.$2 : name,
    meta: size != null && size >= 0 ? fileSize(size) : '',
    location: location,
    media: !allowed && !matched
        ? null
        : Map.unmodifiable({
            'type': kind,
            'resourceId': item['resourceId'],
            'availability': 'available',
            if (name.isNotEmpty) 'name': name,
            if (size != null) 'bytes': size,
            if ((details['sha256'] ?? details['digest']) is String)
              'sha256': details['sha256'] ?? details['digest'],
            if (details['media_type'] is String)
              'media_type': details['media_type'],
          }),
  );
}

Iterable<ContextGroup> _tasks(Json? tasks, bool agents) sync* {
  const children = {'accepted': '启动中', 'resident': '驻留', 'inactive': '未活跃'};
  const jobs = {
    'running': '运行中',
    'stopping': '停止中',
    'failed': '失败',
    'completed': '已完成',
    'killed': '已停止',
  };
  final active = <ContextEntry>[], past = <ContextEntry>[];
  var index = 0;
  for (final item in objects(tasks?[agents ? 'agents' : 'jobs']).take(128)) {
    index++;
    final state = string(item['state']);
    final status = (agents ? children : jobs)[state];
    final label = string(item[agents ? 'label' : 'kind']).trim();
    if (status == null || !_visible(item) || (!agents && label.isEmpty))
      continue;
    final live = agents
        ? state != 'inactive'
        : const {'running', 'stopping', 'failed'}.contains(state);
    (live ? active : past).add(
      ContextEntry(
        agents ? ContextKind.agent : ContextKind.job,
        label.isEmpty ? '子代理 $index' : label,
        meta: status,
        state: state,
        detail: string(item['progress']),
      ),
    );
  }
  if (active.isEmpty && past.isEmpty) return;
  final partial = tasks?[agents ? 'partialAgents' : 'partialJobs'] == true;
  yield ContextGroup(
    agents ? '子代理' : '后台任务',
    List.unmodifiable([...active, ...past]),
    meta: '${partial ? '部分 · ' : ''}${active.length + past.length}',
    compactCount: active.isEmpty ? null : active.length,
  );
}

Iterable<ContextGroup> _plan(Object? raw) sync* {
  if (raw is! List || raw.isEmpty) return;
  const states = {'pending': '未开始', 'in_progress': '进行中', 'completed': '已完成'};
  final items = <ContextEntry>[];
  for (final value in raw) {
    final item = object(value);
    final text = string(item['text']).trim(), state = string(item['state']);
    if (!_visible(item) || text.isEmpty || !states.containsKey(state)) return;
    items.add(
      ContextEntry(ContextKind.plan, text, meta: states[state]!, state: state),
    );
  }
  final done = items.where((i) => i.state == 'completed').length;
  final next = items.indexWhere((i) => i.state != 'completed');
  yield ContextGroup(
    '任务计划',
    List.unmodifiable(items),
    meta: '$done / ${items.length}',
    compactFrom: items.length > 6 && next >= 3 ? next : 0,
  );
}

ContextGroup _details(Json session, String label, String host) {
  final pending = integer(
    object(session['summary'])['count'],
    objects(session['pending']).length,
  );
  final queue = objects(session['queue']).length;
  final model = string(object(session['model'])['model_id']);
  final mode = object(session['executionMode']);
  final modeName = string(mode['label'], string(mode['mode_id']));
  final modeLabel = modeName.isNotEmpty && mode['source'] == 'cached'
      ? '$modeName（上次记录）'
      : modeName;
  return ContextGroup(
    '当前会话',
    List.unmodifiable([
      if (pending > 0)
        ContextEntry(
          ContextKind.request,
          '待处理请求',
          meta: '$pending',
          location: const WorkspaceLocation(destination: 'interaction'),
        ),
      if (queue > 0)
        ContextEntry(
          ContextKind.queue,
          '排队消息',
          meta: '$queue',
          location: const WorkspaceLocation(destination: 'queue'),
        ),
      ContextEntry(
        ContextKind.device,
        host,
        meta: '已连接',
        location: const WorkspaceLocation(destination: 'overview'),
      ),
      ContextEntry(
        ContextKind.folder,
        label,
        meta: session['mode'] == 'read'
            ? '只读'
            : session['occupancy'] == 'external_locked'
            ? '外部占用'
            : '可续聊',
      ),
      if (model.isNotEmpty) ContextEntry(ContextKind.model, model),
      if (modeLabel.isNotEmpty)
        ContextEntry(ContextKind.mode, modeLabel, meta: '执行模式'),
      const ContextEntry(
        ContextKind.diagnostic,
        '会话诊断',
        location: WorkspaceLocation(destination: 'session'),
      ),
    ]),
    kind: ContextGroupKind.details,
  );
}

/// Reader validates revision, file identity, availability and index order.
/// Never compact an invalid file list because diff addresses the host index.
Json checkedChange(Json reply, String seq, {bool summary = false}) {
  final result = object(reply['result']);
  final value = object(result['value']);
  final data = object(value['data']);
  if (value['seq'] != null && _id(value['seq']) != seq)
    throw const ClientFailure('invalid_response');
  if (!_visible(reply) ||
      !_visible(result) ||
      value['availability'] != 'available' ||
      !_visible(value) ||
      !_visible(data) ||
      objects(data['files']).any((f) => !_visible(f))) {
    throw const ClientFailure('unsupported_capability');
  }
  if (summary &&
      (data['turn_id'] != null && data['turn_id'] != seq ||
          data['files'] is! List ||
          objects(data['files']).length != (data['files'] as List).length)) {
    throw const ClientFailure('invalid_response');
  }
  return reply;
}
