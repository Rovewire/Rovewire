import '../core/channel.dart' show ClientFailure;
import '../core/json.dart';

int? _count(Object? n) =>
    n is int && n >= 0 && n <= 9007199254740991 ? n : null;
typedef _Revision = ({Object? turn, Object? change, Object? revision});
_Revision _version(Json data) => (
  turn: data['turn_id'],
  change: data['change_id'],
  revision: data['revision'],
);

class ChangeFile {
  ChangeFile._(Json data, bool canDiff)
    : id = string(data['file_id']),
      added = _count(data['added']),
      deleted = _count(data['deleted']),
      path = string(data['display']).isNotEmpty
          ? string(data['display'])
          : string(data['path']).isNotEmpty
          ? string(data['path'])
          : '未提供路径',
      reason = data['binary'] == true
          ? '二进制文件'
          : data['oversized'] == true
          ? '文件过大'
          : !canDiff
          ? '仅提供摘要'
          : '';
  final String id, path, reason;
  final int? added, deleted;
  String get name => path.split(RegExp(r'[/\\]')).last;
  String get directory => path.substring(0, path.length - name.length);
}

class ChangeSummary {
  ChangeSummary._(Json data, bool canDiff)
    : version = _version(data),
      added = _count(data['added']),
      deleted = _count(data['deleted']),
      partial = data['has_more'] == true,
      files = List.unmodifiable(
        objects(data['files']).map((file) => ChangeFile._(file, canDiff)),
      );
  final _Revision version;
  final int? added, deleted;
  final bool partial;
  final List<ChangeFile> files;
  String get title =>
      partial ? '已显示 ${files.length} 个文件（部分变更）' : '已修改 ${files.length} 个文件';
}

class ChangeDiff {
  ChangeDiff({
    this.loading = false,
    this.text = '',
    this.issue = '',
    this.partial = false,
  });
  final bool loading, partial;
  final String text, issue;
}

String _issue(Object error, String subject) => switch (error) {
  ClientFailure(code: 'unsupported_capability') => '$subject不可用',
  ClientFailure(code: 'payload_too_large') => '$subject过大，无法完整显示。',
  ClientFailure(revoked: true) => '没有权限查看$subject。',
  _ => '暂时无法显示$subject。',
};

Json _available(Json response) {
  final value = object(object(response['result'])['value']);
  final data = object(value['data']);
  if (value['availability'] != 'available' ||
      data['availability'] != null && data['availability'] != 'available') {
    throw const ClientFailure('unsupported_capability');
  }
  if (data.isEmpty) throw const ClientFailure('invalid_response');
  return data;
}

String _source(Json data) {
  for (final key in ['diff', 'patch']) {
    final text = string(data[key]);
    if (text.trim().isNotEmpty) return text;
  }
  final lines = <String>[];
  final hunks = data['hunks'];
  if (hunks is List && hunks.isNotEmpty) {
    for (final chunk in hunks) {
      if (chunk is String) {
        lines.add(chunk);
        continue;
      }
      final h = object(chunk);
      if (h['header'] is String) {
        lines.add(string(h['header']));
      } else if (h['oldStart'] != null || h['newStart'] != null) {
        lines.add(
          '@@ -${integer(h['oldStart'], 1)},${integer(h['oldLines'])} +${integer(h['newStart'], 1)},${integer(h['newLines'])} @@',
        );
      }
      if (h['lines'] is List) {
        for (final line in h['lines'] as List) {
          lines.add(line is String ? line : string(object(line)['text']));
        }
      } else if (h['content'] is String) {
        lines.add(string(h['content']));
      }
    }
  } else {
    for (final key in ['before', 'after']) {
      final text = string(data[key]);
      if (text.isEmpty) continue;
      lines.addAll(
        text.split('\n').map((line) => key == 'before' ? '-$line' : '+$line'),
      );
    }
  }
  return lines.join('\n');
}

/// One reader per mounted summary and access revision. Closing a diff
/// discards its text and retires the corresponding request.
class ChangeReader {
  ChangeReader(this.seq, this.canDiff, this.read, this.changed);
  final String seq;
  final bool canDiff;
  final Future<Json> Function(String, Json) read;
  final void Function() changed;
  ChangeSummary? summary;
  final diffs = <int, ChangeDiff>{};
  String issue = '', notice = '';
  bool loading = false;
  bool _disposed = false;

  void dispose() {
    _disposed = true;
    diffs.clear();
    summary = null;
  }

  Future<ChangeSummary> _summary() async {
    final value = _available(await read('summary', {'seq': seq}));
    if (value['turn_id'] != null && value['turn_id'] != seq ||
        value['files'] is! List ||
        objects(value['files']).length != (value['files'] as List).length) {
      // Never compact malformed lists: the service addresses the original index.
      throw const ClientFailure('invalid_response');
    }
    return ChangeSummary._(value, canDiff);
  }

  Future<void> load() async {
    if (_disposed || loading) return;
    loading = true;
    issue = '';
    diffs.clear();
    summary = null;
    changed();
    try {
      final fresh = await _summary();
      if (!_disposed) summary = fresh;
    } catch (error) {
      if (!_disposed) issue = _issue(error, '文件变更摘要');
    } finally {
      loading = false;
      if (!_disposed) changed();
    }
  }

  void close(int index) {
    if (!_disposed && diffs.remove(index) != null) changed();
  }

  Future<void> _replace([ChangeSummary? fresh]) async {
    notice = '文件列表已变化，已收起原来的差异。';
    diffs.clear();
    if (fresh == null) {
      await load();
    } else {
      summary = fresh;
      changed();
    }
  }

  Future<void> open(int index) async {
    final entry = summary;
    if (_disposed ||
        !canDiff ||
        entry == null ||
        index < 0 ||
        index >= entry.files.length ||
        diffs[index]?.issue.isEmpty == true)
      return;
    final file = entry.files[index];
    if (file.reason.isNotEmpty) return;
    // Bound both in-flight and expanded previews in long file lists.
    if (diffs.length >= 8) diffs.remove(diffs.keys.first);
    final pending = ChangeDiff(loading: true);
    diffs[index] = pending;
    notice = '';
    changed();
    bool current() =>
        !_disposed &&
        identical(entry, summary) &&
        identical(diffs[index], pending);
    Future<Json> fetch() => read('diff', {'seq': seq, 'index': index});
    try {
      Json response;
      try {
        response = await fetch();
      } on ClientFailure catch (error) {
        if (!current()) return;
        // The service keeps only eight summaries. Restore an evicted one
        // once, and only retry a read against the same version and file.
        if (error.code != 'invalid_request' || file.id.isEmpty) rethrow;
        final fresh = await _summary();
        if (!current()) return;
        if (fresh.version != entry.version ||
            index >= fresh.files.length ||
            fresh.files[index].id != file.id ||
            fresh.files[index].reason.isNotEmpty) {
          return await _replace(fresh);
        }
        response = await fetch();
      }
      if (!current()) return;
      final data = _available(response);
      if (_version(data) != entry.version ||
          data['file_id'] != null && data['file_id'] != file.id) {
        return await _replace();
      }
      diffs[index] = ChangeDiff(
        text: _source(data),
        partial: data['truncated'] == true,
      );
    } catch (error) {
      if (!current()) return;
      if (error is ClientFailure && error.code == 'stale_revision')
        return _replace();
      diffs[index] = ChangeDiff(issue: _issue(error, '文件差异'));
    }
    changed();
  }
}
