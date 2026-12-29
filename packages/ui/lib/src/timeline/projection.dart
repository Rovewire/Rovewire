part of 'model.dart';

class _History {
  _History(
    this.items,
    Object? raw,
    this.running,
    this.tools,
    this.commands,
    this.latest,
    this.persisted,
    this.thoughts,
    this.partial,
  ) : source = raw is List ? WeakReference(raw) : null,
      length = raw is List ? raw.length : 0;
  final List<TimelineItem> items;
  final WeakReference<List>? source;
  final int length;
  final bool running, partial;
  final List<TimelineStep> commands;
  final Map<String, Json> tools;
  final Set<String> persisted, thoughts;
  late final List<TimelineTurn> turns = _turns(items);
  final ({String id, int length}) latest;
}

({String id, int length}) _stepActivity(TimelineStep step) => (
  id: '${step.id}/${step.cursor}',
  length: step.detail.length + step.output.length,
);

({String id, int length}) _activity(TimelineItem? item) {
  if (item is TimelineGroup) return _stepActivity(item.steps.last);
  if (item == null) return (id: '', length: 0);
  return (
    id: '${item.id}/${item.cursor}',
    length: item is TimelineMessage ? item.text.length : 0,
  );
}

// Compare the displayed projection, including argument visibility. Rebuilt
// snapshot maps often carry identical commands alongside each text delta.
List<TimelineStep> _commands(List<Json> commands) => commands.isEmpty
    ? const []
    : [
        for (final (i, command) in commands.indexed)
          _event(
            command,
            'cmd:${string(command['requestId'], '$i')}',
            command: true,
          ),
      ];

bool _sameCommands(List<TimelineStep> a, List<TimelineStep> b) {
  if (a.length != b.length) return false;
  for (var i = 0; i < a.length; i++) {
    final x = a[i], y = b[i];
    if (x.id != y.id ||
        x.cursor != y.cursor ||
        x.status != y.status ||
        x.name != y.name ||
        x.detail != y.detail)
      return false;
  }
  return true;
}

typedef _ToolIndex = ({Map<String, Json> byId, List<Json> anonymous});

// Tool arguments and completed output may be large. Never serialize them
// on each text delta just to decide whether the committed history is reusable.
bool _sameTools(Map<String, Json> a, Map<String, Json> b) =>
    a.length == b.length && a.keys.every((key) => mapEquals(a[key], b[key]));

/// Only explicit visibility grants can expose live data. A progress update
/// never replaces a persisted tool's arguments or its terminal result.
_ToolIndex _indexTools(List<Json> tools) {
  final byId = <String, Json>{}, anonymous = <Json>[];
  for (final tool in tools) {
    final id = toolId(tool);
    final meta = <String, dynamic>{
      'callId': _first([tool['callId'], tool['call_id']]),
      'identity': id,
      if (tool['turnId'] ?? tool['turn_id'] case final String turn)
        'turnId': turn,
      if (tool['attemptId'] ?? tool['attempt_id'] case final String attempt)
        'attemptId': attempt,
      if (tool['parentCallId'] != null) 'parentCallId': tool['parentCallId'],
      if (tool['rootCallId'] != null) 'rootCallId': tool['rootCallId'],
      if (tool['revision'] != null) 'revision': tool['revision'],
      'name': string(tool['name']),
      'phase': string(tool['phase']),
      if (tool['order'] != null) 'order': tool['order'],
      'status': _first([
        tool['status'],
      ], _terminal(tool) ? 'unknown' : 'running'),
      'durationMs': tool['durationMs'] ?? tool['duration_ms'],
      if (tool['is_secret'] == true) ...{
        'argumentsState': 'restricted',
        'availability': 'restricted',
      } else ...{
        if (tool['availability'] == 'restricted' || tool['restricted'] == true)
          'availability': 'restricted',
        'argumentsState': tool['argumentsState'],
        if (tool['argumentsState'] == 'available')
          'arguments': tool['arguments'],
        if (_terminal(tool) &&
            tool['availability'] == 'available' &&
            _readable(tool)) ...{
          'availability': 'available',
          'output': tool['output'],
          if (tool['exitCode'] is int) 'exitCode': tool['exitCode'],
        },
      },
    };
    if (id.isEmpty) {
      anonymous.add(meta);
    } else {
      byId.update(id, (prior) => _mergeTool(prior, meta), ifAbsent: () => meta);
    }
  }
  return (byId: byId, anonymous: anonymous);
}

Json _mergeTool(Json prior, Json row, {bool live = false}) {
  BigInt? revision(Json item) =>
      item['revision'] == null ? null : BigInt.tryParse('${item['revision']}');
  final before = revision(prior), after = revision(row);
  final stale = before != null && after != null && after < before;
  final committed =
      live &&
      _terminal(prior) &&
      (before == null || after == null || after <= before);
  final result = stale || committed || _terminal(prior) && !_terminal(row)
      ? prior
      : row;
  final hiddenInput =
      prior['argumentsState'] == 'restricted' ||
      row['argumentsState'] == 'restricted';
  bool hidden(Json v) =>
      v['availability'] == 'restricted' || v['restricted'] == true;
  final input =
      (stale || committed) && prior['arguments'] != null ||
          row['arguments'] == null
      ? prior
      : row;
  return {
    ...result,
    if (prior['parentCallId'] != null) 'parentCallId': prior['parentCallId'],
    if (prior['rootCallId'] != null) 'rootCallId': prior['rootCallId'],
    if (prior['cursor'] != null) 'cursor': prior['cursor'],
    if (stale || after == null && before != null)
      'revision': prior['revision']
    else if (after != null)
      'revision': row['revision'],
    'name': prior['name'] == 'tool'
        ? row['name'] ?? prior['name']
        : prior['name'] ?? row['name'],
    'arguments': hiddenInput ? null : input['arguments'],
    'argumentsState': hiddenInput
        ? 'restricted'
        : input['argumentsState'] ??
              (input['restricted'] == true ? 'restricted' : null),
    if (hidden(row) || hidden(prior)) ...{
      'output': null,
      'exitCode': null,
      'availability': 'restricted',
      'restricted': true,
    },
  };
}

const _remedy = {
  'authentication': '当前账号未通过验证。请重新登录或更新凭据后再试。',
  'provider_ineligible': '当前账号或所在地区暂不支持这项服务。',
  'authentication_required': '请在本机 Agent 中登录后重试。',
  'provider_denied': '提供商拒绝访问，请检查账号权限或切换模型。',
  'provider_timeout': '提供商响应超时，请重试或切换模型。',
  'provider_unavailable': '模型提供商暂时不可用，请检查服务配置或切换模型。',
  'model_unavailable': '当前模型不可用，请切换到可用模型。',
  'context_length_exceeded': '上下文超出模型限制，请压缩对话或切换到支持更长上下文的模型。',
  'rate_limited': '提供商限制了请求频率，请稍后重试或切换模型。',
};

TimelineNotice? _outcome(Json row, Json previous) {
  final id = string(row['turnId']),
      cursor = string(row['cursor']),
      state = string(row['status']);
  final last = BigInt.tryParse(string(previous['cursor']));
  final matches =
      id.isNotEmpty &&
      previous['kind'] == 'gap' &&
      previous['failureTurnId'] == id &&
      previous['attemptId'] == row['attemptId'] &&
      last != null &&
      (last + BigInt.one).toString() == cursor;
  final code = matches ? string(previous['code']) : '';
  final text = switch (state) {
    'failed' => _remedy[code] ?? '本轮执行失败。',
    'interrupted' => '本轮已停止。',
    'unknown' => '本轮结果未确认。',
    _ => '',
  };
  return text.isEmpty
      ? null
      : TimelineNotice(
          'outcome:$id',
          cursor,
          text,
          status: state,
          switchModel:
              state == 'failed' &&
              _remedy.containsKey(code) &&
              code != 'authentication' &&
              code != 'provider_ineligible',
        );
}

String _seq(Json row) {
  final seq = object(row['value'])['seq'] ?? row['cursor'];
  return seq is int || seq is String ? '$seq' : '';
}

_History _project(
  List<Json> rows,
  Object? raw,
  bool running,
  _ToolIndex tools,
  List<TimelineStep> commands,
  bool changes,
  bool mediaAllowed,
  bool summary,
) {
  final calls = <String, Json>{}, linked = <String>{}, emitted = <String>{};
  final latest = <String, int>{}, revisions = <(String, String), int>{};
  final updated = <String, List<String>>{};
  // A cursor can identify several records, even a message and its tools.
  // Deduplicate by entity, preserving the service's order for siblings.
  for (final (index, row) in rows.indexed) {
    final kind = string(row['kind']);
    if (kind == 'tool') {
      final id = toolId(row);
      if (id.isNotEmpty)
        calls.update(
          id,
          (prior) => _mergeTool(prior, row),
          ifAbsent: () => row,
        );
    } else if (kind == 'assistant' || kind == 'user') {
      final id = string(row['messageId']);
      if (id.isNotEmpty) {
        final key = (kind, id), previous = revisions[(kind, id)];
        if (previous != null) {
          final before =
              BigInt.tryParse(string(rows[previous]['revision'])) ?? BigInt.one;
          final after = BigInt.tryParse(string(row['revision'])) ?? BigInt.one;
          if (after < before) continue;
        }
        revisions[key] = index;
      }
    } else if (kind == 'turn') {
      latest['turn:${row['turnId']}'] = index;
    } else if (kind == 'event' && row['eventKey'] == 'workspace.changes') {
      final seq = _seq(row);
      latest['changes:$seq'] = index;
      (updated[seq] ??= []).add(string(row['cursor']));
    }
  }

  // Only the winning revision owns a tool's inline position.
  for (final (i, row) in rows.indexed) {
    if (row['kind'] != 'assistant') continue;
    final id = string(row['messageId']);
    if (id.isNotEmpty && revisions[('assistant', id)] != i) continue;
    linked.addAll(strings(row['toolCalls']).map((id) => transcriptId(row, id)));
    for (final b in objects(row['blocks'])) {
      if (b['kind'] == 'tool') linked.add(toolId(b, row));
    }
  }

  final items = <TimelineItem>[], thoughts = <String>{};
  final steps = <TimelineStep>[];
  final ordinals = <String, int>{};
  String unique(String id) {
    final n = ordinals.update(id, (v) => v + 1, ifAbsent: () => 0);
    return n == 0 ? id : '$id/$n';
  }

  void flush({bool settled = false}) {
    if (steps.isEmpty) return;
    items.add(TimelineGroup(steps, settled || !running));
    steps.clear();
  }

  void call(String id) {
    if (id.isEmpty || !emitted.add(id)) return;
    final row = calls[id], progress = tools.byId[id];
    if (row != null || progress != null) {
      final visible = row != null && progress != null
          ? _mergeTool(row, progress, live: true)
          : row ?? progress!;
      steps.add(_tool(visible, 'id:$id', progress, live: row == null));
    }
  }

  void think(
    String id,
    String cursor,
    String text,
    Object? state, [
    String blockId = '',
  ]) {
    final step = _thought(id, cursor, text, state, summary: summary);
    if (step == null) return;
    if (step.detail.isNotEmpty)
      thoughts.add(blockId.isEmpty ? 'text:${step.detail}' : 'block:$blockId');
    steps.add(step);
  }

  void reply(String id, String cursor, String text, List<TimelineMedia> media) {
    if (text.trim().isEmpty && media.isEmpty) return;
    flush(settled: true);
    items.add(TimelineMessage('assistant:$id', cursor, text, media: media));
  }

  for (final (i, row) in rows.indexed) {
    final cursor = string(row['cursor']), kind = string(row['kind']);
    final id = string(row['messageId']);
    final fallback = cursor.isEmpty ? 'index:$i' : 'cursor:$cursor';
    if (kind == 'historyGap') {
      flush(settled: true);
      items.add(const TimelineNotice('history-gap', '', ''));
    } else if (kind == 'tool') {
      final callId = toolId(row);
      if (callId.isEmpty) {
        steps.add(_tool(row, unique(fallback), null));
      } else if (!linked.contains(callId)) {
        call(callId);
      }
    } else if (kind == 'event') {
      if (row['eventKey'] == 'workspace.changes') {
        final seq = _seq(row);
        if (!changes ||
            seq.isEmpty ||
            latest['changes:$seq'] != i ||
            !_readable(row) ||
            !_readable(object(row['value'])))
          continue;
        flush(settled: true);
        final value = object(row['value']);
        items.add(
          TimelineChange(
            seq,
            cursor,
            List.unmodifiable(updated[seq]!..removeLast()),
            jsonEncode([cursor, value['change_id'], value['revision']]),
          ),
        );
      } else {
        steps.add(_event(row, unique('event:$fallback')));
      }
    } else if (kind == 'turn' && latest['turn:${row['turnId']}'] == i) {
      final outcome = _outcome(row, i > 0 ? rows[i - 1] : const {});
      if (outcome != null) {
        flush();
        items.add(outcome);
      }
    } else if (kind == 'assistant' || kind == 'user') {
      if (id.isNotEmpty && revisions[(kind, id)] != i) continue;
      final key = id.isEmpty
          ? unique('$kind:$fallback')
          : 'id:${Uri.encodeComponent(id)}';
      final blocks = objects(row['blocks']);
      bool inline(Json b) =>
          const {'image', 'video', 'audio', 'file'}.contains(b['kind']);
      var media = <TimelineMedia>[
        if (kind == 'user' || !blocks.any(inline))
          for (final m in objects(row['media']))
            TimelineMedia._from(m, mediaAllowed),
      ];
      if (kind == 'user') {
        flush(settled: true);
        thoughts.clear();
        items.add(
          TimelineMessage(
            'user:$key',
            cursor,
            string(row['text']),
            user: true,
            media: media,
          ),
        );
        continue;
      }
      if (blocks.isEmpty) {
        think(key, cursor, string(row['reasoning']), row['reasoningState']);
        reply(key, cursor, string(row['text']), media);
      } else {
        for (int j = 0; j < blocks.length; j++) {
          final b = blocks[j], part = '$key/$j';
          if (b['kind'] == 'tool') {
            call(toolId(b, row));
          } else if (inline(b)) {
            reply(part, cursor, '', [TimelineMedia._from(b, mediaAllowed)]);
          } else if (b['kind'] == 'reasoning') {
            think(
              part,
              cursor,
              string(b['text']),
              b['availability'] == 'not_recorded'
                  ? 'not_recorded'
                  : !_readable(b)
                  ? 'restricted'
                  : b['availability'] ?? row['reasoningState'],
              blockId(b, row),
            );
          } else if (b['kind'] == 'text') {
            // A fence or a significant space can straddle adjacent blocks.
            final text = StringBuffer();
            do {
              text.write(
                _readable(blocks[j]) ? string(blocks[j]['text']) : '[内容受限]',
              );
              if (j + 1 >= blocks.length || blocks[j + 1]['kind'] != 'text')
                break;
              j++;
            } while (true);
            reply(part, cursor, text.toString(), media);
            media = const [];
          }
        }
        if (media.isNotEmpty) reply('$key/media', cursor, '', media);
      }
      for (final id in strings(row['toolCalls'])) {
        call(transcriptId(row, id));
      }
    }
  }
  final lastActivity = steps.isNotEmpty
      ? _stepActivity(steps.last)
      : _activity(items.lastOrNull);
  steps.addAll(commands);
  flush();
  final last = rows.lastOrNull;
  return _History(
    List.unmodifiable(items),
    raw,
    running,
    tools.byId,
    commands,
    lastActivity,
    emitted,
    thoughts,
    running && last?['kind'] == 'gap' && last?['code'] == 'window_limit',
  );
}

List<TimelineItem> _live(
  Json session,
  _History history,
  _ToolIndex progress,
  Json? tasks,
  bool Function(String) enabled,
) {
  final live = <TimelineItem>[];
  final drafts = objects(session['drafts']);
  // R3 splits tools from text in the snapshot. Restore the native sequence
  // before grouping adjacent text, keeping distinct items even if summaries repeat.
  final parts = <Json>[
    for (final draft in drafts)
      if (_readable(draft) &&
          (draft['kind'] == 'text' ||
              draft['kind'] == 'agent' ||
              draft['kind'] == 'reasoning' ||
              draft['kind'] == 'thinking'))
        draft,
    ...progress.byId.values,
    ...progress.anonymous,
  ];
  if (parts.length > 1 && parts.every((b) => b['order'] != null)) {
    int sequence(Json b) => int.tryParse('${b['order']}') ?? 0;
    parts.sort((a, b) => sequence(a).compareTo(sequence(b)));
  } else if (progress.byId.isNotEmpty || progress.anonymous.isNotEmpty) {
    // Without native ordering, keep tool progress ahead of the final reply.
    final text = parts
        .where((b) => b['kind'] == 'text' || b['kind'] == 'agent')
        .toList();
    parts.removeWhere((b) => b['kind'] == 'text' || b['kind'] == 'agent');
    parts.addAll(text);
  }
  var partial = history.partial;
  for (var i = 0; i < parts.length; i++) {
    final block = parts[i];
    partial = partial || block['truncated'] == true;
    final id = blockId(block);
    if (block['kind'] == 'thinking' || block['kind'] == 'reasoning') {
      final value = string(block['text']).trim();
      if (history.thoughts.contains(id.isEmpty ? 'text:$value' : 'block:$id'))
        continue;
      final step = _thought(
        'live:${id.isEmpty ? i : id}',
        '',
        value,
        'available',
        live: true,
        summary: session['host'] == 'codex',
      );
      if (step != null) live.add(TimelineGroup([step], false));
    } else if (block['kind'] == 'text' || block['kind'] == 'agent') {
      final text = StringBuffer(string(block['text']));
      final start = i;
      while (i + 1 < parts.length &&
          (parts[i + 1]['kind'] == 'text' || parts[i + 1]['kind'] == 'agent')) {
        final next = parts[++i];
        partial = partial || next['truncated'] == true;
        text.write(string(next['text']));
      }
      final body = text.toString(), last = history.items.lastOrNull;
      if (body.isNotEmpty &&
          (last is! TimelineMessage || last.user || last.text != body)) {
        live.add(
          TimelineMessage(
            'live:reply:${id.isEmpty ? start : id}',
            '',
            body,
            // Only the last live prose can still be the writing edge.
            streaming: i == parts.length - 1,
          ),
        );
      }
    } else {
      final call = string(block['identity']);
      if (history.persisted.contains(call)) continue;
      live.add(
        TimelineGroup([
          _tool(block, call.isEmpty ? 'live:$i' : 'id:$call', null, live: true),
        ], false),
      );
    }
  }
  if (live.isEmpty && history.running && !partial) {
    live.add(const TimelineNotice('live:waiting', '', '等待回复…'));
  }
  if (partial)
    live.add(const TimelineNotice('live:partial', '', '当前仅显示部分实时输出。'));
  if (tasks != null &&
      session['key'] != null &&
      tasks['key'] == session['key']) {
    for (final agents in [true, false]) {
      if (!enabled(agents ? 'agent.list' : 'job.list')) continue;
      final values = objects(tasks[agents ? 'agents' : 'jobs']);
      for (final (index, item) in values.take(128).indexed) {
        final state = string(item['state']);
        final label = agents
            ? _first([item['label']], '子代理 ${index + 1}')
            : string(item['kind']);
        if (label.isEmpty ||
            !(agents
                    ? const {'accepted', 'resident', 'inactive'}
                    : const {
                        'running',
                        'stopping',
                        'completed',
                        'killed',
                        'failed',
                      })
                .contains(state))
          continue;
        live.add(
          TimelineTask(
            'task:$agents:$index',
            label,
            state,
            string(item['progress']),
            agents,
          ),
        );
      }
      if (values.length > 128 ||
          tasks[agents ? 'partialAgents' : 'partialJobs'] == true) {
        live.add(
          TimelineNotice(
            'partial:$agents',
            '',
            agents ? '仅显示部分子代理。' : '仅显示部分后台任务。',
          ),
        );
      }
    }
  }
  for (final (i, entry) in objects(session['queue']).indexed) {
    if (entry['placement'] != 'next_step') continue;
    final id = _first([entry['queue_id'], entry['id']]);
    final content = objects(
      entry['content'],
    ).where((p) => p['type'] == 'text').map((p) => string(p['text'])).join(' ');
    live.add(
      TimelineMessage(
        'queue:${id.isEmpty ? i : id}',
        '',
        _first([content, entry['text']], '引导消息'),
        user: true,
        queueId: id,
      ),
    );
  }
  return live;
}
