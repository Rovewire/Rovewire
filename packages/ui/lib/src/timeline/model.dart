import 'dart:convert';
import 'package:flutter/foundation.dart' show mapEquals;
import 'package:crypto/crypto.dart' show sha256;
import '../core/json.dart';
import '../core/transcript.dart';

part 'projection.dart';
part 'steps.dart';

String _marker(List<Object> parts) =>
    sha256.convert(utf8.encode(jsonEncode(parts))).toString();

/// The service owns ordering, authorization and subscription lifetimes.
class TimelineData {
  TimelineData._(
    this._scope,
    this.view,
    this.access,
    this.agentLabel,
    this.emptyMessage,
    this.hasMore,
    this.bindingReady,
    this.before,
    this.bookmarkView,
    this.canDiff,
    this.canRemoveSteer,
    this._restrictions,
    this._history,
    this.live,
  );

  final String _scope, view, access, agentLabel, emptyMessage;
  final String before, bookmarkView;
  final bool bindingReady;
  final bool hasMore, canDiff, canRemoveSteer;
  final TranscriptRestrictions _restrictions;
  final _History _history;
  List<TimelineItem> get history => _history.items;
  List<TimelineTurn> get turns => _history.turns;
  final List<TimelineItem> live;
  Iterable<TimelineItem> get items => history.followedBy(live);

  /// Pending commands, task labels and local send controls are not replies.
  /// Use a message cursor plus a stream offset, never the message contents.
  late final ({String id, int length}) activity = _lastActivity();
  ({String id, int length}) _lastActivity() {
    for (final item in live.reversed) {
      if (item is TimelineMessage && item.streaming || item is TimelineGroup) {
        final progress = _activity(item);
        return (
          id: '${_history.latest.id}/${progress.id}',
          length: progress.length,
        );
      }
    }
    return _history.latest;
  }

  late final String bookmarkTail = _marker([activity.id, activity.length]);

  /// Reuse the same immutable rows and pass previous for live-only updates.
  factory TimelineData.fromSnapshot(
    Json session, {
    String instance = '',
    bool bindingReady = true,
    String? agentLabel,
    TimelineData? previous,
    Json? backgroundTasks,
  }) {
    bindingReady = bindingReady && session['offline'] != true;
    if (!bindingReady) {
      session = {
        ...session,
        'running': false,
        'rows': const <Json>[],
        'drafts': const [],
        'liveTools': const [],
        'commands': const [],
        'queue': const [],
      };
    }
    final scope = transcriptScope(session, instance);
    final view = '$scope/${Uri.encodeComponent(string(session['mode']))}';
    final operations = object(object(session['capabilities'])['operations']);
    final features = strings(session['features']);
    bool enabled(String key) {
      final flag = object(operations[key])['enabled'];
      return bindingReady && (flag is bool ? flag : features.contains(key));
    }

    final access = jsonEncode([
      view,
      bindingReady,
      session['permissions'],
      features,
      operations,
    ]);
    final prior = previous?.access == access ? previous : null;
    final old = prior?._history;
    final withdrawals = previous != null && previous._scope == scope
        ? previous._restrictions
        : const TranscriptRestrictions();
    final (filtered, restrictions) = withdrawals.apply(
      session,
      reuseRows: old != null && identical(session['rows'], old.source?.target),
    );
    session = filtered;
    final raw = session['rows'];
    final running = session['running'] == true;
    final tools = _indexTools([
      for (final draft in objects(session['drafts']))
        if (draft['kind'] == 'tool' || draft['kind'] == 'tool_call') draft,
      ...objects(session['liveTools']),
    ]);
    final commands = _commands(objects(session['commands']));
    final reusable =
        old != null &&
        raw is List &&
        identical(raw, old.source?.target) &&
        old.length == raw.length &&
        old.running == running &&
        _sameTools(old.tools, tools.byId) &&
        _sameCommands(old.commands, commands);
    final history = reusable
        ? old
        : _project(
            objects(raw),
            raw,
            running,
            tools,
            commands,
            enabled('changes.summary'),
            enabled('resource.read'),
            session['host'] == 'codex',
          );
    final live = _live(session, history, tools, backgroundTasks, enabled);
    final empty = !bindingReady
        ? '正在恢复连接…'
        : integer(object(session['summary'])['count']) > 0 ||
              objects(session['pending']).isNotEmpty
        ? '有待处理的请求，请查看下方的操作。'
        : session['mode'] == 'read'
        ? '此会话为只读，暂无消息。'
        : object(session['controls'])['can_submit'] == false
        ? '暂无消息，当前无法发送。'
        : '对话已就绪，输入内容即可开始交流。';
    return TimelineData._(
      scope,
      view,
      access,
      agentLabel ?? string(session['host']),
      empty,
      session['hasMore'] == true,
      bindingReady,
      string(session['next']),
      previous != null && previous.view == view
          ? previous.bookmarkView
          : _marker([
              string(session['viewId']),
              string(session['epoch']),
              string(session['mode']),
            ]),
      enabled('changes.diff'),
      enabled('queue.update') && session['mode'] != 'read',
      restrictions,
      history,
      List.unmodifiable(live),
    );
  }
}

sealed class TimelineItem {
  const TimelineItem(this.id, this.cursor);
  final String id, cursor;
}

class TimelineMessage extends TimelineItem {
  const TimelineMessage(
    super.id,
    super.cursor,
    this.text, {
    this.user = false,
    this.streaming = false,
    this.media = const [],
    this.queueId,
  });
  final bool user, streaming;
  final String text;
  final String? queueId;
  final List<TimelineMedia> media;
}

class TimelineMedia {
  TimelineMedia._(
    this.type,
    this.name,
    this.availability,
    this.resourceId,
    this.canOpen,
    this._fields,
  );
  final String type, name, availability, resourceId;
  final bool canOpen;
  final Json _fields;
  Json toJson() => Map.of(_fields);

  factory TimelineMedia._from(Json row, bool allowed) {
    final type = _first([row['type'], row['kind']], 'file');
    final id = _first([row['resourceId'], row['resource_id']]);
    final state = row['restricted'] == true
        ? 'restricted'
        : string(row['availability'], 'available');
    final available = state == 'available' && row['unavailable'] != true;
    final name = available
        ? _first(
            [row['name'], row['filename'], row['display']],
            switch (type) {
              'image' => '图片',
              'audio' => '音频',
              'video' => '视频',
              _ => '文件',
            },
          )
        : state == 'restricted'
        ? '附件受限'
        : '附件不可用';
    return TimelineMedia._(
      type,
      name,
      state,
      available ? id : '',
      allowed && available && id.isNotEmpty,
      {
        'type': type,
        'availability': state,
        if (available) ...{
          'resourceId': id,
          for (final key in const [
            'name',
            'filename',
            'display',
            'size',
            'bytes',
            'mime',
            'mediaType',
            'media_type',
            'sha256',
            'digest',
            'preview',
            'detail',
          ])
            if (row[key] is String || row[key] is int) key: row[key],
        },
      },
    );
  }
}

class TimelineNotice extends TimelineItem {
  const TimelineNotice(
    super.id,
    super.cursor,
    this.text, {
    this.status = '',
    this.switchModel = false,
  });
  final String text, status;
  final bool switchModel;
}

class TimelineChange extends TimelineItem {
  TimelineChange(this.seq, String cursor, this.previousCursors, this.revision)
    : super('changes:$seq', cursor);
  final String seq, revision;
  final List<String> previousCursors;
}

class TimelineTask extends TimelineItem {
  TimelineTask(String id, this.label, this.status, this.progress, this.agent)
    : super(id, '');
  final String label, status, progress;
  final bool agent;
}

class TimelineGroup extends TimelineItem {
  TimelineGroup(List<TimelineStep> items, bool settled)
    : steps = List.unmodifiable(items),
      autoCollapsed = settled && !items.any((s) => s.attention),
      super('group:${items.first.id}', '');
  final List<TimelineStep> steps;
  final bool autoCollapsed;
  bool get defaultCollapsed =>
      autoCollapsed || (steps.length > 5 && steps.any((s) => !s.attention));
  late final bool hasError = steps.any((s) => s.error);
  late final String summary = _summary();
  String _summary() {
    if (steps.length == 1) return steps.first.summary;
    final counts = <String, int>{};
    for (final step in steps) {
      final label = switch (step.kind) {
        'thinking' => '段思考',
        'program' => '次代码执行',
        'command' => '条命令',
        'read' => '次读取',
        'edit' => '次编辑',
        'search' => '次搜索',
        'event' => '条记录',
        _ => '次工具调用',
      };
      counts[label] = (counts[label] ?? 0) + 1;
    }
    final rows = counts.entries.toList();
    return [
      for (final row in rows.take(rows.length > 3 ? 2 : 3))
        '${row.value} ${row.key}',
      if (rows.length > 3)
        '${steps.length - rows[0].value - rows[1].value} 项其他操作',
    ].join(' · ');
  }
}

class TimelineTurn {
  TimelineTurn(this.id, this.cursor, this.prompt, this.reply);
  final String id, cursor, prompt, reply;
}

String _excerpt(String text) {
  final buffer = StringBuffer();
  for (final word in RegExp(r'\S{1,181}').allMatches(text)) {
    if (buffer.isNotEmpty) buffer.write(' ');
    buffer.write(word[0]);
    if (buffer.length > 180) {
      final value = buffer.toString();
      final last = value.codeUnitAt(179);
      return '${value.substring(0, last >= 0xd800 && last <= 0xdbff ? 179 : 180)}…';
    }
  }
  return buffer.toString();
}

List<TimelineTurn> _turns(List<TimelineItem> items) {
  final turns = <TimelineTurn>[];
  TimelineMessage? user;
  var reply = '';
  void finish() {
    final current = user;
    if (current == null) return;
    final prompt = _excerpt(current.text);
    turns.add(
      TimelineTurn(
        current.id,
        current.cursor,
        prompt.isNotEmpty
            ? prompt
            : current.media.isNotEmpty
            ? '附件消息'
            : '空消息',
        reply,
      ),
    );
  }

  for (final item in items) {
    if (item is TimelineMessage && item.user) {
      finish();
      user = item;
      reply = '';
    } else if (user != null && reply.length < 180) {
      if (item is TimelineMessage) {
        final text = _excerpt(item.text);
        reply = _excerpt(
          '$reply ${text.isEmpty && item.media.isNotEmpty ? '附件回复' : text}',
        );
      } else if (item is TimelineNotice && reply.isEmpty) {
        reply = _excerpt(item.text);
      }
    }
  }
  finish();
  return List.unmodifiable(turns);
}
