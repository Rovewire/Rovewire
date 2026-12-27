import 'dart:async';
import 'dart:collection';
import 'package:flutter/foundation.dart';
import 'package:flutter/scheduler.dart';
import 'json.dart';
import 'storage.dart';
import 'channel.dart';

/// Editing text lives outside the transcript. Only this record is written,
/// never a transport response, file, approval form or session credential.
class EditorRecord {
  EditorRecord(this.scope, Json stored)
    : text = string(stored['text']),
      cursor = integer(stored['cursor'], -1),
      offset = stored['offset'] is num
          ? (stored['offset'] as num).toDouble()
          : 0,
      follow = stored['follow'] != false;
  final String scope;
  String text;
  int cursor;
  double offset;
  bool follow;
  int revision = 0;
  int savedRevision = 0;
  bool get dirty => savedRevision != revision;
  Json get value => {
    'text': text,
    'cursor': cursor,
    'follow': follow,
    'offset': offset,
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

  void remember(EditorRecord record, double offset, bool follow) {
    if (!offset.isFinite ||
        _disposed ||
        (record.offset - offset).abs() < .5 && follow == record.follow)
      return;
    record.offset = offset;
    record.follow = follow;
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
