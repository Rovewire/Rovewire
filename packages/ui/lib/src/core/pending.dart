import 'dart:async';
import 'dart:convert';

import 'channel.dart';
import 'json.dart';
import 'identity.dart';
import 'storage.dart';

part 'accepted.dart';

enum Outcome { accepted, queued, failedAfterSubmit, rejected, unresolved }

const sessionSelectors = {
  'permissions': 'permission.select',
  'reasoning': 'reasoning.select',
  'models': 'model.select',
  'modes': 'mode.select',
};
const writeOperations = {
  ...sessionSelectors,
  'submit': 'message.submit',
  'cancel': 'attempt.cancel',
  'respond': 'interaction.respond',
  'queue': 'queue.update',
  'command': 'command.invoke',
  'release': 'session.release',
  'resume': 'session.resume',
  'rename': 'session.rename',
  'archive': 'session.archive',
  'compact': 'context.compact',
};

/// Capture the selected card before the first await. Only the identifiers
/// needed to check a receipt leave memory. The form and answer never do.
typedef ReplyIdentity = ({
  String id,
  String attempt,
  String turn,
  String activeTurn,
  String activeAttempt,
  String permission,
  String form,
  bool background,
});

ReplyIdentity replyIdentity(SessionSnapshot snapshot, Json payload) {
  const stale = ClientFailure('stale_revision');
  final value = snapshot.value;
  final controls = object(value['controls']);
  final summary = object(value['summary']);
  final id = string(payload['interactionId']);
  final matches = objects(
    value['pending'],
  ).where((item) => item['interaction_id'] == id);
  if (id.trim().isEmpty ||
      string(payload['revision']).trim().isEmpty ||
      controls['can_respond'] != true ||
      summary['claimable'] == true ||
      summary['count'] != null && integer(summary['count']) <= 0 ||
      matches.length != 1) {
    throw stale;
  }
  final item = matches.single;
  final kind = string(item['kind']);
  if (item['revision'] != payload['revision'] ||
      item['state'] != 'open' ||
      item['is_secret'] == true ||
      kind.isEmpty) {
    throw stale;
  }
  final background =
      item['is_blocking'] == false &&
      (kind == 'question' || kind == 'request_user_input');
  final activeTurn = string(controls['turn_id']);
  final controlAttempt = string(controls['active_attempt_id']);
  final activeAttempt = string(value['activeAttemptId'], controlAttempt);
  final turn = string(item['turn_id'], activeTurn);
  final attempt = string(item['attempt_id'], activeAttempt);
  if (!background &&
      (activeTurn.isNotEmpty && turn != activeTurn ||
          activeAttempt.isNotEmpty && attempt != activeAttempt ||
          controlAttempt.isNotEmpty && attempt != controlAttempt)) {
    throw stale;
  }
  return (
    id: id,
    attempt: attempt,
    turn: turn,
    activeTurn: background ? '' : activeTurn,
    activeAttempt: background ? '' : activeAttempt,
    permission: string(object(value['permissions'])['current']),
    form: jsonEncode(item),
    background: background,
  );
}

Json freezeAnswer(Json payload) => object(jsonDecode(jsonEncode(payload)));

/// Bind a confirmation and its optional local copy to the exact access view.
/// The stored fingerprint contains no paths, policy details or form contents.
String writeView(String scope, String instance, SessionSnapshot s) => recordKey(
  'view',
  identity([
    scope,
    instance,
    s.target.hostRef,
    s.key,
    string(s.value['bindingId']),
    s.target.sessionId,
    s.target.agentId,
    string(s.value['viewId']),
    string(s.value['epoch']),
    string(s.value['mode']),
    string(object(s.value['permissions'])['current']),
  ]),
);

/// No missing or conflicting receipt can convert uncertainty into permission
/// to send a second time. A committed history row is also authoritative.
Outcome classifyReceipt(String id, Json lookup, {PendingWrite? entry}) {
  final op = entry?.operation ?? 'submit';
  final feature = writeOperations[op];
  final message = op == 'submit';
  final reply = op == 'respond';
  if (id.isEmpty ||
      feature == null ||
      entry != null && entry.id != id ||
      lookup['found'] != true ||
      lookup['code'] == 'outcome_unknown' ||
      lookup['status'] == 'error' ||
      lookup.containsKey('original_request_id') &&
          lookup['original_request_id'] != id ||
      lookup.containsKey('result') && lookup['result'] is! Json)
    return Outcome.unresolved;
  final result = object(lookup['result']);
  final receipts = [
    if (lookup.containsKey('outcome')) object(lookup['outcome']),
    if (lookup.containsKey('receipt')) object(lookup['receipt']),
    if (result.containsKey('receipt')) object(result['receipt']),
  ];
  for (final source in [lookup, result, ...receipts, object(lookup['error'])]) {
    if (entry != null &&
        (source.containsKey('binding_id') &&
                source['binding_id'] != entry.binding ||
            source.containsKey('session_id') &&
                source['session_id'] != entry.session)) {
      return Outcome.unresolved;
    }
    for (final field in const ['op', 'operation', 'original_op']) {
      if (source.containsKey(field) &&
          source[field] != feature &&
          source[field] != op) {
        return Outcome.unresolved;
      }
    }
  }
  if (result.containsKey('error') || result['code'] == 'outcome_unknown') {
    return Outcome.unresolved;
  }
  if (lookup.containsKey('error')) {
    final error = object(lookup['error']);
    if (receipts.isNotEmpty ||
        result.isNotEmpty ||
        error['code'] == 'outcome_unknown' ||
        error.containsKey('request_id') && error['request_id'] != id) {
      return Outcome.unresolved;
    }
    return switch (error['effect']) {
      'none' => Outcome.rejected,
      'admitted' || 'applied' => Outcome.failedAfterSubmit,
      _ => Outcome.unresolved,
    };
  }
  if (receipts.isEmpty) return Outcome.unresolved;
  final first = receipts.first;
  if (lookup.containsKey('effect') && lookup['effect'] != first['effect'] ||
      result.containsKey('effect') && result['effect'] != first['effect']) {
    return Outcome.unresolved;
  }
  // The service can supply several projections. An omitted optional field
  // is allowed but every supplied identity must agree across all projections.
  final identifiers = <String, String>{
    if (message) 'client_message_id': id,
    if (reply && entry != null && entry.interaction.isNotEmpty)
      'entity_id': entry.interaction,
    if (entry != null && entry.attempt.isNotEmpty) 'attempt_id': entry.attempt,
    if (entry != null && entry.turn.isNotEmpty) 'turn_id': entry.turn,
  };
  for (final receipt in receipts) {
    if (receipt['receipt_id'] != id ||
        receipt['state'] != first['state'] ||
        receipt['effect'] != first['effect'] ||
        !message && receipt.containsKey('client_message_id')) {
      return Outcome.unresolved;
    }
    for (final source in [receipt, object(receipt['evidence'])]) {
      for (final key in const [
        'client_message_id',
        'entity_id',
        'turn_id',
        'attempt_id',
      ]) {
        if (!source.containsKey(key)) continue;
        final value = string(source[key]);
        if (value.isEmpty ||
            identifiers.putIfAbsent(key, () => value) != value) {
          return Outcome.unresolved;
        }
      }
    }
  }
  return switch ((first['state'], first['effect'])) {
    ('accepted', 'admitted') || ('completed', 'applied') => Outcome.accepted,
    ('queued', 'admitted') when message => Outcome.queued,
    ('failed', 'none') ||
    ('expired', 'none') when message || op == 'command' => Outcome.rejected,
    ('failed', 'admitted' || 'applied') when message || op == 'command' =>
      Outcome.failedAfterSubmit,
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
    this.draftTag, {
    this.viewTag = '',
    this.interaction = '',
    this.attempt = '',
    this.turn = '',
    List<String> files = const [],
  }) : _sentFiles = {for (final id in files) recordKey('file', id)};
  final String id, instance, binding, session, operation, draftTag;
  final String viewTag, interaction, attempt, turn;
  // Attachment selection is transient. A late confirmation may only remove
  // the original selection, never a newer upload. No file identity is saved.
  final Set<String> _sentFiles;
  bool sentAttachment(Json file) =>
      _sentFiles.isNotEmpty &&
      _sentFiles.contains(recordKey('file', string(file['resource_id'])));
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
      viewTag: string(v['viewTag']),
      interaction: string(v['interaction']),
      attempt: string(v['attempt']),
      turn: string(v['turn']),
    );
  }
  Json get json => {
    'id': id,
    'instance': instance,
    'binding': binding,
    'session': session,
    'operation': operation,
    if (draftTag.isNotEmpty) 'draftTag': draftTag,
    if (viewTag.isNotEmpty) 'viewTag': viewTag,
    if (interaction.isNotEmpty) 'interaction': interaction,
    if (attempt.isNotEmpty) 'attempt': attempt,
    if (turn.isNotEmpty) 'turn': turn,
  };
  bool same(String current, SessionTarget target) =>
      instance == current &&
      session == target.sessionId &&
      binding == target.key;
  bool matchesView(String scope, SessionSnapshot snapshot) =>
      viewTag.isEmpty || viewTag == writeView(scope, instance, snapshot);
  bool inHistory(SessionSnapshot current) =>
      operation == 'submit' &&
      objects(
        current.value['rows'],
      ).any((v) => v['kind'] == 'user' && v['clientMessageId'] == id);
}

/// Records only identifiers and a digest of the editor revision. There is no
/// executable payload here and hence no replay operation on startup.
class WriteJournal {
  WriteJournal(this.records) : copies = AcceptedMessages(records);
  final LocalRecords records;
  final AcceptedMessages copies;
  final _entries = <String, PendingWrite>{};
  final _loading = <String, Future<void>>{};
  PendingWrite? operator [](String scope) => _entries[scope];

  Future<void> load(String scope) {
    return _loading.putIfAbsent(scope, () async {
      try {
        if (!_entries.containsKey(scope)) {
          final v = await records.read(recordKey('pending', scope));
          if (v.isNotEmpty)
            _entries.putIfAbsent(scope, () => PendingWrite.load(v));
        }
        try {
          await copies.load(scope, _entries[scope]?.id);
        } on ClientFailure {
          // A damaged display cache must not prevent reading the authorized
          // session. LocalRecords has already reported the storage warning.
        }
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
    String draft, {
    String viewTag = '',
    ReplyIdentity? reply,
    List<String> files = const [],
  }) async {
    if (_entries.containsKey(scope))
      throw const ClientFailure('outcome_unknown', unknown: true);
    final entry = PendingWrite(
      newRequestId(),
      instance,
      target.key,
      target.sessionId,
      op,
      draft.isEmpty ? '' : recordKey('text', draft),
      viewTag: viewTag,
      interaction: reply?.id ?? '',
      attempt: reply?.attempt ?? '',
      turn: reply?.turn ?? '',
      files: files,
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
