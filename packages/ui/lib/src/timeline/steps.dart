part of 'model.dart';

String _first(List<Object?> values, [String fallback = '']) {
  for (final value in values) {
    if (value is String && value.trim().isNotEmpty) return value;
  }
  return fallback;
}

bool _readable(Json row) =>
    row['is_secret'] != true &&
    row['restricted'] != true &&
    (row['availability'] == null || row['availability'] == 'available');

const _labels = {
  'completed': '已完成',
  'failed': '失败',
  'error': '失败',
  'cancelled': '已取消',
  'interrupted': '已中断',
  'running': '运行中',
  'accepted': '已受理',
  'queued': '已排队',
  'pending': '等待中',
  'proposed': '等待中',
  'awaiting': '等待中',
  'awaiting_approval': '等待确认',
  'unknown': '状态未知',
};
const _ended = {'completed', 'failed', 'error', 'cancelled', 'interrupted'};
bool _terminal(Json row) =>
    _ended.contains(row['status']) ||
    row['phase'] == 'end' ||
    row['phase'] == 'tool_execution_end';

String _operation(String name) => switch (name.toLowerCase()) {
  'run_code' || 'runcode' => 'program',
  'bash' ||
  'shell' ||
  'exec' ||
  'sh' ||
  'terminal' ||
  'run_command' ||
  'exec_command' ||
  'shell_command' => 'command',
  'read' || 'read_file' || 'view_file' => 'read',
  'edit' ||
  'write' ||
  'write_file' ||
  'edit_file' ||
  'apply_patch' ||
  'multiedit' => 'edit',
  'search' || 'grep' || 'glob' || 'search_files' => 'search',
  _ => 'tool',
};

class _Arguments {
  _Arguments(this.value);
  final Object value;
  late final Object parsed = _parse();
  Object _parse() {
    if (value is! String) return value;
    final text = (value as String).trim();
    try {
      final parsed = jsonDecode(text);
      if (parsed is Map || parsed is List) return parsed as Object;
    } on FormatException {
      // Plain commands are valid too.
    }
    return text;
  }

  String get description => string(
    object(parsed)['description'],
  ).trim().replaceAll(RegExp(r'\s+'), ' ');
  String get command =>
      _first([object(parsed)['command'], object(parsed)['cmd']]).trim();
  String get path {
    final map = object(parsed);
    return _first([
      map['path'],
      map['file_path'],
      map['filePath'],
      map['file'],
    ]).trim();
  }

  bool get commandOnly =>
      command.isNotEmpty &&
      object(parsed).length == 1 &&
      object(parsed).values.first == command;
  late final String formatted = parsed is String
      ? parsed as String
      : const JsonEncoder.withIndent('  ').convert(parsed);
}

class TimelineStep {
  TimelineStep._(
    this.id,
    this.cursor,
    this.kind,
    this.name,
    this.status, {
    this.callId = '',
    this.executionId = '',
    this.parentId = '',
    this.rootId = '',
    this.durationMs,
    this.detail = '',
    this.output = '',
    this.errorText = '',
    this.diff = '',
    this.firstLine,
    this.note = '',
    this.unavailable = '',
    this.argsRestricted = false,
    this.outputRestricted = false,
    this.live = false,
    this.tool = false,
    _Arguments? args,
  }) : _args = args;
  final String id,
      cursor,
      kind,
      name,
      status,
      callId,
      executionId,
      parentId,
      rootId,
      detail,
      output,
      errorText,
      diff,
      note,
      unavailable;
  final bool argsRestricted, outputRestricted, live, tool;
  final int? durationMs, firstLine;
  final _Arguments? _args;
  String get argsFormatted => _args?.formatted ?? '';
  String get commandLine => _args?.command ?? '';
  bool get commandOnly => kind == 'command' && (_args?.commandOnly ?? false);
  bool get error => status == 'failed' || status == 'error';
  bool get active => !_ended.contains(status) && status != 'unknown';
  bool get attention => active || error || status == 'unknown';
  bool get flowing => tool && active && status != 'awaiting_approval';
  bool get hasDetail =>
      _args != null ||
      detail.isNotEmpty ||
      output.isNotEmpty ||
      errorText.isNotEmpty ||
      diff.isNotEmpty ||
      note.isNotEmpty;
  String get statusLabel => _labels[status] ?? '状态未知';
  String get summary {
    if (!tool) return name;
    if (kind == 'program') {
      final description = _args?.description ?? '';
      return description.isEmpty ? '执行代码' : '执行代码 · $description';
    }
    if (live && !flowing) return '$statusLabel · $name';
    if (!hasDetail) {
      final action =
          const {
            'read': '读取',
            'edit': '编辑',
            'search': '搜索',
            'command': '命令',
          }[kind] ??
          name;
      return status == 'completed' ? '$action$statusLabel' : action;
    }
    final cmd = commandLine;
    if (cmd.isNotEmpty)
      return '$name · ${cmd.length > 56 ? '${cmd.substring(0, 56)}…' : cmd}';
    final path = _args?.path ?? '';
    if (path.isNotEmpty) return '$name · ${path.split(RegExp(r'[/\\]')).last}';
    return kind == 'command' ? '运行命令 · $name' : '调用工具 · $name';
  }

  Iterable<String> get searchable sync* {
    yield summary;
    if (!commandOnly) yield argsFormatted;
    yield detail;
    yield output;
    yield errorText;
    yield diff;
    yield note;
  }
}

String _error(Object? error) {
  if (error is String) return _first([error]);
  final value = object(error);
  final head = [
    if (value['code'] is int || string(value['code']).isNotEmpty)
      '[${value['code']}]',
    if (string(value['name']).isNotEmpty) value['name'],
  ].join(' ');
  return [
    if (head.isNotEmpty) head,
    _first([value['reason'], value['message']]),
  ].where((v) => v.isNotEmpty).join(': ');
}

TimelineStep _tool(Json row, String id, Json? progress, {bool live = false}) {
  final name = _first([row['name'], progress?['name']], 'Tool');
  final state = progress != null && !_terminal(row)
      ? progress['status']
      : row['status'];
  final status = _labels.containsKey(state) ? string(state) : 'unknown';
  final restricted =
      row['restricted'] == true || row['availability'] == 'restricted';
  final showArgs =
      row['is_secret'] != true &&
      (row['argumentsState'] == 'available' ||
          !live && row['argumentsState'] == null && !restricted);
  final ended = _terminal(row);
  final showResult =
      ended && _readable(row) && (!live || row['availability'] == 'available');
  final input = showArgs ? row['arguments'] : null;
  final args = input == null || input is String && input.trim().isEmpty
      ? null
      : _Arguments(input);
  final output = showResult ? _first([row['output']]) : '';
  final error = showResult ? _error(row['error']) : '';
  final details = showResult
      ? object(row['details'])
      : const <String, dynamic>{};
  final diff = _first([details['diff'], details['patch']]);
  final notes = [
    if (showResult && row['exitCode'] is int) '退出码 ${row['exitCode']}',
    for (final entry in const {
      'linesTruncated': '输出行已截断',
      'matchLimitReached': '匹配数达到上限',
      'resultLimitReached': '结果数达到上限',
      'entryLimitReached': '条目数达到上限',
      'imageUnsupportedByModel': '当前模型不支持图像内容',
    }.entries)
      if (details[entry.key] == true) entry.value,
    for (final entry in const {
      'truncation': '截断信息',
      'fullOutputPath': '完整输出路径',
      'fullOutputError': '完整输出读取错误',
    }.entries)
      if (details[entry.key] != null) '${entry.value}：${details[entry.key]}',
  ];
  if (showResult &&
      row['truncated'] == true &&
      notes.isEmpty &&
      (output.isNotEmpty ||
          error.isNotEmpty ||
          diff.isNotEmpty ||
          args != null)) {
    notes.add('仅显示部分输出。');
  }
  final duration = int.tryParse(
    '${row['durationMs'] ?? progress?['durationMs']}',
  );
  final argRestricted = row['argumentsState'] == 'restricted';
  return TimelineStep._(
    'tool:$id',
    string(row['cursor']),
    _operation(name),
    name,
    status,
    callId: string(row['callId']),
    executionId: toolId(row),
    parentId: transcriptId(row, string(row['parentCallId'])),
    rootId: transcriptId(row, string(row['rootCallId'])),
    args: args,
    tool: true,
    live: live,
    durationMs: duration,
    firstLine: int.tryParse('${details['firstChangedLine']}'),
    output: output,
    errorText: error,
    diff: diff,
    note: notes.join(' · '),
    argsRestricted: argRestricted,
    outputRestricted: ended && restricted,
    unavailable:
        live ||
            !ended && !argRestricted ||
            args != null ||
            output.isNotEmpty ||
            error.isNotEmpty ||
            diff.isNotEmpty ||
            notes.isNotEmpty
        ? ''
        : restricted || argRestricted
        ? '详情受限'
        : _ended.contains(status) || status == 'unknown'
        ? '未记录详情'
        : '',
  );
}

const _interaction = {
  'approval': '操作授权',
  'command_approval': '命令执行',
  'file_approval': '文件修改',
  'permissions': '权限请求',
  'confirm': '操作确认',
  'question': '问题',
  'request_user_input': '问题',
  'select': '选项',
  'input': '文本输入',
  'editor': '内容编辑',
  'elicitation': '信息请求',
};
const _decisions = {
  'allow_once': '已允许一次',
  'allow_session': '本次会话已允许',
  'allow_rule': '已应用规则',
  'decline': '已拒绝',
  'cancel': '已取消',
};
const _reasons = {
  'answered': '已答复',
  'resolved_externally': '已在其他窗口处理',
  'withdrawn': '已撤回',
  'expired': '已过期',
  'unavailable': '已失效',
};

TimelineStep _event(Json row, String id, {bool command = false}) {
  final key = command ? 'command' : string(row['eventKey']);
  final payload = command ? row : object(row['value']);
  final value = _readable(row) && _readable(payload)
      ? payload
      : const <String, dynamic>{};
  final state = value['state'] ?? value['status'];
  final status = _labels.containsKey(state)
      ? string(state)
      : command
      ? 'accepted'
      : 'completed';
  var title = '操作记录', detail = '';
  if (key == 'compaction')
    title = status == 'completed' ? '已压缩会话上下文' : '压缩会话上下文';
  if (key == 'interaction.history') {
    title = _interaction[value['kind']] ?? '交互记录';
    final outcome = _decisions[value['decision']] ?? _reasons[value['reason']];
    if (outcome != null) title += ' · $outcome';
  }
  if (key == 'command') {
    final raw = _first([
      value['name'],
      value['command_id'],
      value['commandId'],
    ]).trim().replaceFirst(RegExp('^/'), '');
    final safe =
        RegExp(r'^[\p{L}\p{N}_.:-]{1,96}$', unicode: true).hasMatch(raw) &&
        !RegExp(
          r'^[a-f0-9]{8}-[a-f0-9-]{27}$',
          caseSensitive: false,
        ).hasMatch(raw);
    title = safe ? '命令 /$raw' : '命令记录';
    final permission = value['arguments_state'] ?? value['argumentsState'];
    if (permission == null || permission == 'available') {
      final args = _first([value['arguments']]);
      detail = _first([
        value['command'],
      ], safe && args.isNotEmpty ? '/$raw' : '');
      if (args.isNotEmpty)
        detail = [if (detail.isNotEmpty) detail, args].join(' ');
    }
  }
  return TimelineStep._(
    'event:$id',
    string(row['cursor']),
    key == 'command' ? 'command' : 'event',
    title,
    status,
    detail: detail,
  );
}

const _hiddenThought = {'[思考内容受限]', 'restricted', '[内容受限]'};
TimelineStep? _thought(
  String id,
  String cursor,
  String text,
  Object? state, {
  bool live = false,
  bool summary = false,
}) {
  final body = text.trim();
  final hidden = state == 'restricted' || _hiddenThought.contains(body);
  if (state == 'not_recorded' || !hidden && body.isEmpty || live && hidden)
    return null;
  return TimelineStep._(
    'think:$id',
    cursor,
    'thinking',
    summary && !hidden
        ? '思考摘要'
        : live
        ? '正在思考…'
        : '思考过程',
    live ? 'running' : 'completed',
    detail: hidden ? '' : body,
    live: live,
    unavailable: hidden ? '策略受限，未公开原文' : '',
  );
}
