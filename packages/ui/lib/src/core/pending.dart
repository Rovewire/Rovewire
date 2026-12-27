import 'channel.dart';
import 'json.dart';
import 'identity.dart';
import 'storage.dart';

enum Outcome { accepted, rejected, unresolved }

/// No missing or conflicting receipt can convert uncertainty into permission
/// to send a second time. A committed history row is also authoritative.
Outcome classifyReceipt(String id, Json lookup) {
  if (lookup['found'] != true ||
      lookup['original_request_id'] != null &&
          lookup['original_request_id'] != id)
    return Outcome.unresolved;
  final receipts = [
    if (lookup.containsKey('outcome')) object(lookup['outcome']),
    if (lookup.containsKey('receipt')) object(lookup['receipt']),
    if (object(lookup['result']).containsKey('receipt'))
      object(object(lookup['result'])['receipt']),
  ];
  if (lookup['error'] != null) {
    final error = object(lookup['error']);
    if (receipts.isEmpty &&
        error['effect'] == 'none' &&
        error['code'] != 'outcome_unknown') {
      return Outcome.rejected;
    }
    return Outcome.unresolved;
  }
  if (receipts.isEmpty) return Outcome.unresolved;
  final first = receipts.first;
  if (receipts.any(
    (v) =>
        v['receipt_id'] != id ||
        v['state'] != first['state'] ||
        v['effect'] != first['effect'],
  ))
    return Outcome.unresolved;
  return switch ((first['state'], first['effect'])) {
    ('accepted', 'admitted') ||
    ('completed', 'applied') ||
    ('queued', 'admitted') => Outcome.accepted,
    ('failed', 'none') || ('expired', 'none') => Outcome.rejected,
    _ => Outcome.unresolved,
  };
}

class PendingWrite {
  PendingWrite(
    this.id,
    this.instance,
    this.binding,
    this.session,
    this.operation,
    this.draftTag,
  );
  final String id, instance, binding, session, operation, draftTag;
  factory PendingWrite.load(Json v) {
    if ([
      'id',
      'instance',
      'binding',
      'session',
      'operation',
    ].any((k) => string(v[k]).isEmpty)) {
      throw const ClientFailure('storage');
    }
    return PendingWrite(
      v['id'],
      v['instance'],
      v['binding'],
      v['session'],
      v['operation'],
      string(v['draftTag']),
    );
  }
  Json get json => {
    'id': id,
    'instance': instance,
    'binding': binding,
    'session': session,
    'operation': operation,
    if (draftTag.isNotEmpty) 'draftTag': draftTag,
  };
  bool same(String current, SessionTarget target) =>
      instance == current &&
      session == target.sessionId &&
      binding == target.key;
  bool inHistory(SessionSnapshot current) =>
      operation == 'submit' &&
      objects(
        current.value['rows'],
      ).any((v) => v['kind'] == 'user' && v['clientMessageId'] == id);
}

/// Records only identifiers and a digest of the editor revision. There is no
/// executable payload here and hence no replay operation on startup.
class WriteJournal {
  WriteJournal(this.records);
  final LocalRecords records;
  final _entries = <String, PendingWrite>{};
  final _loading = <String, Future<void>>{};
  PendingWrite? operator [](String scope) => _entries[scope];

  Future<void> load(String scope) {
    if (_entries.containsKey(scope)) return Future.value();
    return _loading.putIfAbsent(scope, () async {
      try {
        final v = await records.read(recordKey('pending', scope));
        if (v.isNotEmpty)
          _entries.putIfAbsent(scope, () => PendingWrite.load(v));
      } finally {
        _loading.remove(scope);
      }
    });
  }

  Future<PendingWrite> begin(
    String scope,
    String instance,
    SessionTarget target,
    String op,
    String draft,
  ) async {
    if (_entries.containsKey(scope))
      throw const ClientFailure('outcome_unknown', unknown: true);
    final entry = PendingWrite(
      newRequestId(),
      instance,
      target.key,
      target.sessionId,
      op,
      draft.isEmpty ? '' : recordKey('text', draft),
    );
    _entries[scope] = entry;
    try {
      await records.save(recordKey('pending', scope), entry.json);
    } catch (_) {
      _entries.remove(scope);
      rethrow;
    }
    return entry;
  }

  Future<void> finish(String scope, PendingWrite entry) async {
    if (_entries[scope] != entry) return;
    await records.save(recordKey('pending', scope), null);
    if (_entries[scope] == entry) _entries.remove(scope);
  }
}
