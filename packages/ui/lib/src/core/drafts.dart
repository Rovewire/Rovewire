import 'dart:async';
import 'dart:collection';
import 'package:flutter/foundation.dart';
import 'package:flutter/scheduler.dart';
import 'json.dart';
import 'storage.dart';
import 'channel.dart';

final _readingStamp = RegExp(r'^[0-9a-f]{64}$');

final _journalPosition = RegExp(r'^[1-9]\d{0,18}$');

/// Only a stable row, its viewport offset, cursor and two opaque position markers
/// may accompany an unread flag. Never persist arbitrary caller fields.
Json readingBookmark(Json value) {
  final id = value['id'], offset = value['offset'];
  final view = string(value['view']), tail = string(value['tail']);
  if (value['v'] != 1 ||
      value['follow'] != false ||
      id is! String ||
      id.isEmpty ||
      id.length > 256 ||
      id.contains(RegExp(r'[\x00-\x1f\x7f]')) ||
      offset is! num ||
      !offset.isFinite ||
      offset.abs() > 100000 ||
      value.containsKey('view') && !_readingStamp.hasMatch(view) ||
      value.containsKey('tail') && !_readingStamp.hasMatch(tail)) {
    return const {'v': 1, 'follow': true};
  }
  return {
    'v': 1,
    'follow': false,
    'id': id,
    'offset': offset.toDouble(),
    if (value['unread'] == true) 'unread': true,
    if (view.isNotEmpty) 'view': view,
    if (view.isNotEmpty && _journalPosition.hasMatch(string(value['position'])))
      'position': value['position'],
    if (tail.isNotEmpty) 'tail': tail,
  };
}

/// Editing text lives outside the transcript. Only this record is written,
/// never a transport response, file, approval form or session credential.
class EditorRecord {
  EditorRecord(this.scope, Json stored)
    : text = string(stored['text']),
      cursor = integer(stored['cursor'], -1),
      offset = stored['offset'] is num
          ? (stored['offset'] as num).toDouble()
          : 0,
      anchor = string(stored['anchor']),
      unread = stored['unread'] == true,
      readingView = string(stored['readingView']),
      readingTail = string(stored['readingTail']),
      readingPosition = string(stored['readingPosition']),
      follow = stored['follow'] != false;
  final String scope;
  final inherited = <String, String>{};
  String text;
  int cursor;
  double offset;
  bool follow, unread;
  String anchor, readingView, readingTail, readingPosition;
  Json get bookmark => readingBookmark({
    'v': 1,
    'follow': follow,
    'id': anchor,
    'offset': offset,
    'unread': unread,
    if (readingView.isNotEmpty) 'view': readingView,
    if (readingTail.isNotEmpty) 'tail': readingTail,
    if (readingPosition.isNotEmpty) 'position': readingPosition,
  });
  int revision = 0;
  int savedRevision = 0;
  bool get dirty => savedRevision != revision;
  Json get value => {
    'text': text,
    'cursor': cursor,
    'follow': follow,
    'offset': offset,
    if (!follow) ...{
      'anchor': anchor,
      if (unread) 'unread': true,
      if (_readingStamp.hasMatch(readingView)) 'readingView': readingView,
      if (_readingStamp.hasMatch(readingTail)) 'readingTail': readingTail,
      if (_readingStamp.hasMatch(readingView) &&
          _journalPosition.hasMatch(readingPosition))
        'readingPosition': readingPosition,
    },
  };
}

class EditorRecords {
  EditorRecords(this.records);
  final LocalRecords records;
  final _recent = LinkedHashMap<String, EditorRecord>();
  final _loading = <String, Future<EditorRecord>>{};
  final _dirty = <EditorRecord>{};
  final hasChanges = ValueNotifier<int>(0);
  int? _frame;
  bool _disposed = false;

  bool hasText(String scope) => _recent[scope]?.text.isNotEmpty == true;

  Future<EditorRecord> open(String scope) async {
    final cached = _recent.remove(scope);
    if (cached != null) {
      _recent[scope] = cached;
      return cached;
    }
    return _loading.putIfAbsent(scope, () async {
      try {
        final stored = await records.read(recordKey('draft', scope));
        if (_disposed) throw const ClientFailure('changed');
        final result = EditorRecord(scope, stored);
        _recent[scope] = result;
        _trim();
        return result;
      } finally {
        _loading.remove(scope);
      }
    });
  }

  Future<EditorRecord> openWithSources(
    String scope,
    Map<String, String> sources,
  ) async {
    final current = await open(scope);
    final inherited = <String, String>{};
    for (final source in sources.entries) {
      if (source.key == scope) continue;
      final previous = await open(source.key);
      if (previous.text.isNotEmpty) inherited[source.value] = previous.text;
    }
    current.inherited
      ..clear()
      ..addAll(inherited);
    return current;
  }

  void _trim() {
    if (_recent.length <= 16) return;
    for (final entry in _recent.values.toList()) {
      if (_recent.length <= 16) return;
      if (!entry.dirty) _recent.remove(entry.scope);
    }
  }

  void edit(EditorRecord record, String text, int cursor) {
    if (_disposed || record.text == text && record.cursor == cursor) return;
    final changed = record.text.isEmpty != text.isEmpty;
    record.text = text;
    record.cursor = cursor;
    if (changed) hasChanges.value++;
    _mark(record);
  }

  void rememberBookmark(EditorRecord record, Json position) {
    final value = readingBookmark(position);
    remember(
      record,
      (value['offset'] as double?) ?? 0,
      value['follow'] != false,
      anchor: string(value['id']),
      unread: value['unread'] == true,
      readingView: string(value['view']),
      readingTail: string(value['tail']),
      readingPosition: string(value['position']),
    );
  }

  void remember(
    EditorRecord record,
    double offset,
    bool follow, {
    String anchor = '',
    bool unread = false,
    String readingView = '',
    String readingTail = '',
    String readingPosition = '',
  }) {
    if (!offset.isFinite ||
        _disposed ||
        anchor.length > 256 ||
        (record.offset - offset).abs() < .5 &&
            follow == record.follow &&
            anchor == record.anchor &&
            unread == record.unread &&
            readingView == record.readingView &&
            readingTail == record.readingTail &&
            readingPosition == record.readingPosition)
      return;
    record.offset = offset;
    record.anchor = anchor;
    record.follow = follow;
    record.unread = unread;
    record.readingView = readingView;
    record.readingTail = readingTail;
    record.readingPosition = readingPosition;
    _mark(record);
  }

  void _mark(EditorRecord record) {
    record.revision++;
    _recent[record.scope] = record;
    _dirty.add(record);
    _frame ??= SchedulerBinding.instance.scheduleFrameCallback((_) {
      _frame = null;
      unawaited(
        flush().catchError((Object _) {
          /* warning is shown by LocalRecords */
        }),
      );
    });
  }

  Future<void> _save(EditorRecord record) async {
    if (!record.dirty) return;
    final revision = record.revision;
    await records.save(
      recordKey('draft', record.scope),
      record.text.isEmpty && record.follow ? null : record.value,
    );
    record.savedRevision = revision;
    if (!record.dirty) _dirty.remove(record);
  }

  Future<void> flush() async {
    if (_frame != null) {
      SchedulerBinding.instance.cancelFrameCallbackWithId(_frame!);
      _frame = null;
    }
    await Future.wait(_dirty.toList().map(_save));
    _trim();
  }

  Future<void> clearSent(EditorRecord editor, String tag) async {
    if (tag.isEmpty || recordKey('text', editor.text) != tag) return;
    edit(editor, '', 0);
    await _save(editor);
  }

  void dispose() {
    _disposed = true;
    unawaited(flush().catchError((Object _) {}));
    hasChanges.dispose();
  }
}
