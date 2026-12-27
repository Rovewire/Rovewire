part of 'session.dart';

const _selectors = {
  'permissions': 'permission.select',
  'reasoning': 'reasoning.select',
  'models': 'model.select',
  'modes': 'mode.select',
};
const _features = {
  ..._selectors,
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

/// Validate the controls again *after* persisting the write intent. The active
/// turn, queue and permission form may all change while the disk is busy.
void _checkIntent(
  SessionSnapshot s,
  String op,
  Json payload,
  List<Json> files,
) {
  final feature = _features[op];
  if (feature == null || !s.supports(feature))
    throw const ClientFailure('unsupported_capability');
  final v = s.value, c = object(v['controls']);
  final capability = object(
    object(object(v['capabilities'])['operations'])[feature],
  );
  final attempt = string(v['activeAttemptId'], string(c['active_attempt_id']));
  final sameTurn =
      attempt.isNotEmpty &&
      attempt == payload['attemptId'] &&
      string(c['turn_id']).isNotEmpty;
  final revision = string(v['queueRevision']);
  void require(bool condition) {
    if (!condition) throw const ClientFailure('stale_revision');
  }

  switch (op) {
    case 'submit':
      final mode = string(payload['mode']);
      final ids = strings(payload['files']);
      final attachments = files.map((v) => string(v['resource_id'])).toList();
      if (string(payload['text']).trim().isEmpty ||
          payload['files'] is! List ||
          ids.length != (payload['files'] as List).length ||
          ids.contains('') ||
          ids.toSet().length != ids.length ||
          !listEquals(ids, attachments) ||
          (ids.isNotEmpty && mode != 'start')) {
        throw const ClientFailure('invalid_request');
      }
      require(
        strings(v['submitModes'] ?? capability['modes']).contains(mode) &&
            (capability['modes'] == null ||
                strings(capability['modes']).contains(mode)),
      );
      final lane = objects(
        capability['placements'],
      ).where((l) => l['mode'] == mode).firstOrNull;
      if (mode == 'start') {
        require(
          !s.running &&
              c['can_submit'] == true &&
              v['queueStatus'] != 'unknown',
        );
        if (objects(v['queue']).isNotEmpty)
          require(
            revision.isNotEmpty &&
                payload['acknowledgedQueueRevision'] == revision,
          );
      } else {
        require(s.running && lane != null);
        if (mode == 'steer') require(sameTurn && c['can_steer'] == true);
      }
      if (lane?['requires_turn'] == true) require(sameTurn);
      if (lane?['requires_queue_revision'] == true)
        require(
          revision.isNotEmpty &&
              payload['acknowledgedQueueRevision'] == revision,
        );
    case 'cancel':
      require(s.running && sameTurn && c['can_cancel'] == true);
    case 'queue':
      require(
        revision.isNotEmpty &&
            revision == payload['queueRevision'] &&
            strings(capability['modes']).contains(payload['action']) &&
            objects(
              v['queue'],
            ).any((item) => item['queue_id'] == payload['itemId']),
      );
      if (payload['action'] == 'steer')
        require(s.running && attempt.isNotEmpty && c['can_steer'] == true);
    case 'respond':
      require(
        string(payload['interactionId']).isNotEmpty &&
            string(payload['revision']).isNotEmpty &&
            objects(v['pending'])
                    .where(
                      (form) =>
                          form['interaction_id'] == payload['interactionId'] &&
                          form['revision'] == payload['revision'] &&
                          form['is_secret'] != true,
                    )
                    .length ==
                1,
      );
    case 'release':
      require(c['can_release'] == true);
    case 'resume':
      require(c['can_resume'] != false);
    case 'command':
      require(string(payload['commandId']).isNotEmpty);
    default:
      require(
        !s.running &&
            payload['confirm'] == true &&
            (!_selectors.containsKey(op) || payload['action'] == 'select'),
      );
  }
}

extension SessionActions on SessionController {
  Future<Json> action(String op, Json payload, {required int version}) async {
    final s = current, draft = editor;
    if (!_valid(version) || s == null || draft == null || !online)
      throw const ClientFailure('changed');
    if (op == 'fork') {
      if (busy ||
          !await create(s.target.host, s.target.workspaceId, source: s)) {
        throw const ClientFailure('session_busy');
      }
      return {'session': current?.value};
    }
    final channelKey = draft.scope;
    if (op == 'candidates' ||
        op == 'changes' ||
        op == 'workspace' ||
        _selectors.containsKey(op) &&
            const {'catalog', 'list'}.contains(payload['action'])) {
      final reply = op == 'candidates'
          ? await api.read(s.key, op, {
              'kind': string(payload['kind']),
              'query': string(payload['query']),
            })
          : await api.action(s.key, op, payload);
      if (!_valid(version) || !online || !s.sameView(current!.value))
        throw const ClientFailure('changed');
      return reply;
    }
    if (!writable) throw const ClientFailure('grant_denied');
    if (busy)
      throw ClientFailure(
        pending ? 'outcome_unknown' : 'session_busy',
        unknown: pending,
      );
    if (op != 'pending') _checkIntent(s, op, payload, attachments);
    _busy.add(channelKey);
    _notify();
    var dispatched = false;
    PendingWrite? entry;
    try {
      if (op == 'pending') {
        // This explicit click may claim an interaction. A plain refresh never
        // performs it. Its result is a snapshot, not a message receipt.
        final result = await api.action(s.key, op, {
          'requestId': newRequestId(),
        });
        if (!_valid(version) || !online) throw const ClientFailure('changed');
        _replace(object(result['snapshot']));
        return result;
      }
      await editors.flush();
      if (!_valid(version) || !writable) throw const ClientFailure('changed');
      final text =
          op == 'submit' && draft.text.trim() == string(payload['text']).trim()
          ? draft.text
          : '';
      entry = await journal.begin(
        channelKey,
        directory.instance,
        s.target,
        op,
        text,
      );
      if (!_valid(version) ||
          !writable ||
          !s.sameView(current!.value) ||
          s.value['head'] != current!.value['head'] ||
          op == 'submit' && text.isNotEmpty && draft.text != text) {
        throw const ClientFailure('changed');
      }
      _checkIntent(current!, op, payload, attachments);
      dispatched = true;
      final result = await api.action(s.key, op, {
        ...payload,
        'requestId': entry.id,
      });
      final snapshot = object(result['snapshot']);
      if (!s.target.sameBinding(snapshot) ||
          result['requestId'] != entry.id ||
          classifyReceipt(entry.id, {
                'found': true,
                'result': result['result'],
              }) !=
              Outcome.accepted) {
        throw const ClientFailure('outcome_unknown', unknown: true);
      }
      try {
        SessionSnapshot(snapshot);
        await editors.clearSent(draft, entry.draftTag);
        await journal.finish(channelKey, entry);
      } on ClientFailure {
        throw const ClientFailure('outcome_unknown', unknown: true);
      }
      if (_valid(version) && online) {
        if (op == 'submit') attachments.clear();
        _replace(snapshot);
        if (const {
          'rename',
          'archive',
          'submit',
          'release',
          'resume',
        }.contains(op))
          unawaited(directory.refresh());
      }
      return result;
    } on ClientFailure catch (e) {
      if (entry != null && (!dispatched || !e.unknown))
        await journal.finish(channelKey, entry);
      if (_valid(version)) {
        if (e.revoked) leave();
        message = e.unknown
            ? const ClientFailure('outcome_unknown').message
            : e.message;
        if (!e.unknown && !e.revoked) refresh.request();
      }
      rethrow;
    } finally {
      _busy.remove(channelKey);
      _notify();
    }
  }

  Future<void> reconcileWrite() async {
    final s = current, draft = editor, version = _selection;
    if (s == null || draft == null || !online || _busy.contains(draft.scope))
      return;
    final key = draft.scope;
    final entry = journal[key];
    if (entry == null || !_checking.add(key)) return;
    try {
      var outcome = entry.inHistory(s) ? Outcome.accepted : Outcome.unresolved;
      if (outcome == Outcome.unresolved &&
          s.supports('request.lookup') &&
          entry.same(directory.instance, s.target)) {
        final value = await api.action(s.key, 'lookup', {
          'requestId': entry.id,
        });
        if (!_valid(version) ||
            !online ||
            !s.target.sameBinding(object(value['snapshot'])))
          return;
        _replace(object(value['snapshot']));
        outcome = entry.inHistory(current!)
            ? Outcome.accepted
            : classifyReceipt(entry.id, object(value['lookup']));
      }
      if (outcome == Outcome.unresolved) {
        message = const ClientFailure('outcome_unknown').message;
        return;
      }
      if (outcome == Outcome.accepted)
        await editors.clearSent(draft, entry.draftTag);
      await journal.finish(key, entry);
      if (!_valid(version)) return;
      if (outcome == Outcome.accepted) {
        if (entry.operation == 'submit') attachments.clear();
        recoveryRevision++;
        message = '已核对，操作已被接收。';
      } else {
        message = '已确认操作未生效，可检查后重试。';
      }
    } on ClientFailure catch (e) {
      if (!_valid(version)) return;
      if (e.revoked) leave();
      message = e.revoked ? e.message : '暂时无法核对结果，请勿重复提交。';
    } finally {
      _checking.remove(key);
      _notify();
    }
  }
}
