part of 'pending.dart';

/// A short-lived local display copy. The durable journal cannot reconstruct a
/// request from this record: it has no operation, answers or attachment grants.
class AcceptedMessages {
  AcceptedMessages(this.records);
  final LocalRecords records;
  static const _lifetime = Duration(minutes: 30);
  static const _limit = 8;
  final _copies = <String, List<Json>>{};

  static bool _fresh(Json copy, int now) {
    final at = integer(copy['at'], -1);
    return at >= 0 && at <= now && now - at < _lifetime.inMilliseconds;
  }

  Future<void> load(String scope, String? pending) async {
    if (_copies.containsKey(scope)) return;
    final saved = await records.read(recordKey('outgoing', scope));
    if (saved.isEmpty || _copies.containsKey(scope)) return;
    final now = DateTime.now().millisecondsSinceEpoch;
    final valid = <String, Json>{};
    for (final copy in objects(saved['items'])) {
      final id = string(copy['requestId']);
      final kinds = copy['fileKinds'];
      if (id.isEmpty ||
          string(copy['view']).isEmpty ||
          string(copy['text']).trim().isEmpty ||
          kinds is! List ||
          kinds.any((k) => k != 'image' && k != 'file') ||
          copy['accepted'] != true &&
              (copy['accepted'] != false || id != pending) ||
          copy['accepted'] == true && !_fresh(copy, now)) {
        continue;
      }
      valid[id] = copy;
    }
    _copies[scope] = valid.values.toList();
    if (valid.length != objects(saved['items']).length) await _save(scope);
  }

  Future<void> _save(String scope) {
    final items = _copies[scope]!;
    if (items.isEmpty) _copies.remove(scope);
    return records.save(
      recordKey('outgoing', scope),
      items.isEmpty ? null : {'items': items},
    );
  }

  /// Save separately before dispatch so later edits and a restart cannot
  /// replace the submitted text. An unconfirmed copy is never displayed.
  Future<void> stage(
    String scope,
    PendingWrite entry,
    SessionSnapshot s,
    String text,
    List<String> fileKinds,
  ) {
    final items = _copies.putIfAbsent(scope, () => []);
    items.add({
      'requestId': entry.id,
      'view': entry.viewTag,
      'text': text,
      'cut': string(s.value['cut']),
      'fileKinds': fileKinds,
      'accepted': false,
    });
    return _save(scope);
  }

  Future<void> resolve(
    String scope,
    PendingWrite entry,
    Outcome outcome,
    SessionSnapshot snapshot,
  ) async {
    final items = _copies[scope];
    if (items == null) return;
    final index = items.indexWhere((c) => c['requestId'] == entry.id);
    if (index < 0) return;
    // Only a new turn stages a copy. Some hosts admit it through their
    // queue even though it is already running and the queue is empty.
    final admittedStart =
        outcome == Outcome.queued && objects(snapshot.value['queue']).isEmpty;
    if ((outcome == Outcome.accepted ||
            outcome == Outcome.failedAfterSubmit ||
            admittedStart) &&
        !entry.inHistory(snapshot) &&
        items[index]['view'] == entry.viewTag) {
      items[index] = {
        ...items[index],
        'accepted': true,
        'at': DateTime.now().millisecondsSinceEpoch,
        'executionFailed': outcome == Outcome.failedAfterSubmit,
      };
      if (items.length > _limit) items.removeRange(0, items.length - _limit);
    } else {
      items.removeAt(index);
    }
    await _save(scope);
  }

  Future<void> discardUnsent(String scope, String id) async {
    final items = _copies[scope];
    if (items == null) return;
    final length = items.length;
    items.removeWhere((c) => c['requestId'] == id && c['accepted'] == false);
    if (items.length != length) await _save(scope);
  }

  // Some hosts omit client_message_id in persisted native history. Only an
  // already admitted copy can use this fallback, never an unresolved write.
  static bool _echo(Json copy, Json row) {
    final text = string(row['text']);
    final tail = object(row['restrictedTail']);
    if (tail.isEmpty && text.trim() != string(copy['text']).trim())
      return false;
    final cut = BigInt.tryParse(string(copy['cut']));
    final cursor = BigInt.tryParse(string(row['cursor']));
    if (cut == null || cursor == null || cursor <= cut) return false;
    final images = strings(copy['fileKinds']).where((k) => k == 'image').length;
    final length = integer(tail['textLength'], -1);
    if (tail.isNotEmpty) {
      return tail['count'] == images &&
          length >= 0 &&
          length <= text.length &&
          text.substring(0, length).trim() == string(copy['text']).trim();
    }
    return objects(row['media']).where((f) => f['type'] == 'image').length ==
        images;
  }

  List<Json> visible(String scope, String instance, SessionSnapshot snapshot) {
    final items = _copies[scope];
    if (items == null || !items.any((c) => c['accepted'] == true))
      return const [];
    final view = writeView(scope, instance, snapshot);
    final now = DateTime.now().millisecondsSinceEpoch;
    final previous = items.length;
    items.removeWhere(
      (c) => c['accepted'] == true && (c['view'] != view || !_fresh(c, now)),
    );
    final users = objects(
      snapshot.value['rows'],
    ).where((r) => r['kind'] == 'user');
    // Match explicit IDs first. An ID-less row must consume at most one copy,
    // including across subsequent rebuilds or a reload of the same history.
    final ids = {
      for (final r in users)
        if (r['clientMessageId'] != null) r['clientMessageId'],
    };
    items.removeWhere(
      (c) => c['accepted'] == true && ids.contains(c['requestId']),
    );
    for (final row in users) {
      if (items.isEmpty) break;
      if (row['clientMessageId'] != null) continue;
      final matches = items
          .where((c) => c['accepted'] == true && _echo(c, row))
          .toList();
      if (matches.isEmpty) continue;
      items.remove(matches.first);
      for (final other in matches.skip(1)) {
        other['cut'] = row['cursor'];
      }
    }
    if (previous != items.length) {
      unawaited(_save(scope).catchError((Object _) {}));
    }
    return [
      for (final copy in items)
        if (copy['accepted'] == true)
          {
            'requestId': copy['requestId'],
            'text': copy['text'],
            'fileKinds': List<String>.unmodifiable(strings(copy['fileKinds'])),
            'executionFailed': copy['executionFailed'] == true,
          },
    ];
  }
}
