part of 'session.dart';

/// Validate the controls again *after* persisting the write intent. The active
/// turn, queue and permission form may all change while the disk is busy.
ReplyIdentity? _checkIntent(
  SessionSnapshot s,
  String op,
  Json payload,
  List<Json> files,
) {
  final feature = writeOperations[op];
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
      return replyIdentity(s, payload);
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
            (!sessionSelectors.containsKey(op) ||
                payload['action'] == 'select'),
      );
  }
  return null;
}

class _ReceiptFailure extends ClientFailure {
  const _ReceiptFailure(this.admitted)
    : super(admitted ? 'failed_after_submit' : 'rejected');
  final bool admitted;
  @override
  String get message =>
      admitted ? '操作已受理，但执行失败。请核对后再决定下一步。' : '已确认操作未生效，可检查后重试。';
}

extension SessionActions on SessionController {
  /// Local, non-interactive text for the current authorized conversation.
  List<Json> get outgoing {
    final s = current, key = scope;
    if (!online ||
        s == null ||
        key == null ||
        key != s.target.localKey(directory.status))
      return const [];
    return journal.copies.visible(key, directory.instance, s);
  }

  Future<void> _settle(
    EditorRecord draft,
    PendingWrite entry,
    Outcome outcome,
    SessionSnapshot snapshot,
  ) async {
    final key = draft.scope;
    if (entry.operation == 'submit') {
      await journal.copies.resolve(key, entry, outcome, snapshot);
      if (outcome != Outcome.rejected) {
        await editors.clearSent(draft, entry.draftTag);
      }
    }
    await journal.finish(key, entry);
  }

  Future<Json> action(String op, Json payload, {required int version}) async {
    final s = current, draft = editor, view = _viewRevision;
    if (!_valid(version) || s == null || draft == null || !online)
      throw const ClientFailure('changed');
    bool currentView() =>
        _valid(version) &&
        view == _viewRevision &&
        online &&
        s.sameView(current!.value);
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
        sessionSelectors.containsKey(op) &&
            const {'catalog', 'list'}.contains(payload['action'])) {
      try {
        final reply = op == 'candidates'
            ? await api.read(s.key, op, {
                'kind': string(payload['kind']),
                'query': string(payload['query']),
                if (payload['page'] is String) 'page': string(payload['page']),
              })
            : await api.action(s.key, op, payload);
        if (!currentView()) throw const ClientFailure('changed');
        return reply;
      } on ClientFailure catch (error) {
        if (!currentView()) throw const ClientFailure('changed');
        if (error.revoked) leave();
        rethrow;
      }
    }
    if (!writable) throw const ClientFailure('grant_denied');
    if (busy)
      throw ClientFailure(
        pending ? 'outcome_unknown' : 'session_busy',
        unknown: pending,
      );
    final reply = op == 'pending'
        ? null
        : _checkIntent(s, op, payload, attachments);
    if (op == 'respond') payload = freezeAnswer(payload);
    if (op == 'submit')
      payload = {...payload, 'files': strings(payload['files'])};
    final text =
        op == 'submit' && draft.text.trim() == string(payload['text']).trim()
        ? draft.text
        : '';
    final instance = directory.instance;
    final viewTag = op == 'submit' || op == 'respond'
        ? writeView(channelKey, instance, s)
        : '';
    final fileKinds = [
      if (op == 'submit')
        for (final file in attachments)
          file['kind'] == 'image' ? 'image' : 'file',
    ];
    _busy[channelKey] = op;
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
        if (!currentView()) throw const ClientFailure('changed');
        _replace(object(result['snapshot']));
        return result;
      }
      await editors.flush();
      if (!currentView() || !writable) throw const ClientFailure('changed');
      entry = await journal.begin(
        channelKey,
        instance,
        s.target,
        op,
        text,
        viewTag: viewTag,
        reply: reply,
        files: op == 'submit' ? strings(payload['files']) : const [],
      );
      if (op == 'submit' && payload['mode'] == 'start') {
        await journal.copies.stage(
          channelKey,
          entry,
          s,
          text.isEmpty ? string(payload['text']) : text,
          fileKinds,
        );
      }
      if (!_valid(version) ||
          !writable ||
          instance != directory.instance ||
          reply?.background != true &&
              s.value['head'] != current!.value['head'] ||
          op == 'submit' && text.isNotEmpty && draft.text != text) {
        throw const ClientFailure('changed');
      }
      if (!currentView() ||
          _checkIntent(current!, op, payload, attachments) != reply ||
          !entry.matchesView(channelKey, current!)) {
        throw const ClientFailure('stale_revision');
      }
      final preset = op == 'permissions' && payload['action'] == 'select'
          ? string(payload['id'])
          : '';
      dispatched = true;
      final result = await api.action(s.key, op, {
        ...payload,
        'requestId': entry.id,
      });
      final snapshot = object(result['snapshot']);
      final outcome = classifyReceipt(entry.id, {
        ...result,
        'found': true,
      }, entry: entry);
      if (!s.target.sameBinding(snapshot) ||
          instance != directory.instance ||
          result['status'] != 'ok' ||
          result['requestId'] != entry.id ||
          object(result['result'])['receipt'] == null ||
          outcome == Outcome.unresolved) {
        throw const ClientFailure('outcome_unknown', unknown: true);
      }
      try {
        final confirmed = SessionSnapshot(snapshot);
        // The subscription can publish our new preset before the write
        // returns. Settle this one receipt, without applying its older view.
        final observedSelection =
            preset.isNotEmpty &&
            _valid(version) &&
            writable &&
            _viewRevision == view + 1 &&
            outcome == Outcome.accepted &&
            object(object(result['result'])['receipt'])['effect'] ==
                'applied' &&
            s.sameContext(snapshot) &&
            object(s.value['permissions'])['current'] != preset &&
            object(snapshot['permissions'])['current'] == preset &&
            current!.sameView(snapshot);
        if (!entry.matchesView(channelKey, confirmed) ||
            _valid(version) &&
                (!currentView() && !observedSelection ||
                    !entry.matchesView(channelKey, current!))) {
          throw const ClientFailure('outcome_unknown', unknown: true);
        }
        await _settle(draft, entry, outcome, confirmed);
      } on ClientFailure {
        throw const ClientFailure('outcome_unknown', unknown: true);
      }
      if (currentView()) {
        if (op == 'submit' && outcome != Outcome.rejected) {
          attachments.removeWhere(entry.sentAttachment);
        }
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
      if (outcome == Outcome.failedAfterSubmit || outcome == Outcome.rejected) {
        throw _ReceiptFailure(outcome == Outcome.failedAfterSubmit);
      }
      return result;
    } on ClientFailure catch (e) {
      // A service error may have lost the receipt's effect. Never interpret
      // a bare "failed" or "expired" as proof the message was not sent.
      final unknown =
          e.unknown ||
          dispatched &&
              e.details['effect'] != 'none' &&
              (const {
                    'failed',
                    'expired',
                    'timeout',
                    'http_error',
                  }.contains(e.code) ||
                  e.details['effect'] != null);
      if (entry != null &&
          journal[channelKey] == entry &&
          (!dispatched || !unknown)) {
        try {
          await journal.copies.discardUnsent(channelKey, entry.id);
        } finally {
          await journal.finish(channelKey, entry);
        }
      }
      if (_valid(version) && view == _viewRevision) {
        if (e.revoked) leave();
        message = unknown
            ? const ClientFailure('outcome_unknown').message
            : e.message;
        if (!unknown && !e.revoked) refresh.request();
      }
      if (unknown && !e.unknown) {
        throw const ClientFailure('outcome_unknown', unknown: true);
      }
      rethrow;
    } finally {
      _busy.remove(channelKey);
      _notify();
    }
  }

  Future<void> reconcileWrite() async {
    final s = current, draft = editor, version = _selection;
    final view = _viewRevision;
    bool currentView() => _valid(version) && view == _viewRevision && online;
    if (s == null || draft == null || !online || _busy.containsKey(draft.scope))
      return;
    final key = draft.scope;
    final entry = journal[key];
    if (entry == null ||
        !entry.same(directory.instance, s.target) ||
        !entry.matchesView(key, s) ||
        !_checking.add(key))
      return;
    try {
      var outcome = entry.inHistory(s) ? Outcome.accepted : Outcome.unresolved;
      if (outcome == Outcome.unresolved && s.supports('request.lookup')) {
        final value = await api.action(s.key, 'lookup', {
          'requestId': entry.id,
        });
        if (!currentView() ||
            !entry.same(directory.instance, current!.target) ||
            !s.target.sameBinding(object(value['snapshot'])))
          return;
        final checked = SessionSnapshot(object(value['snapshot']));
        _replace(checked.value);
        if (!currentView() ||
            !entry.matchesView(key, checked) ||
            !entry.matchesView(key, current!)) {
          return;
        }
        outcome = entry.inHistory(current!)
            ? Outcome.accepted
            : classifyReceipt(entry.id, object(value['lookup']), entry: entry);
      }
      if (outcome == Outcome.unresolved) {
        message = const ClientFailure('outcome_unknown').message;
        return;
      }
      await _settle(draft, entry, outcome, current!);
      if (!currentView()) return;
      if (outcome != Outcome.rejected && entry.operation == 'submit') {
        attachments.removeWhere(entry.sentAttachment);
      }
      recoveryRevision++;
      message = switch (outcome) {
        Outcome.failedAfterSubmit => const _ReceiptFailure(true).message,
        Outcome.rejected => const _ReceiptFailure(false).message,
        Outcome.queued => '已核对，消息已排队。',
        _ => '已核对，操作已被接收。',
      };
    } on ClientFailure catch (e) {
      if (!currentView()) return;
      if (e.revoked) leave();
      message = e.revoked ? e.message : '暂时无法核对结果，请勿重复提交。';
    } finally {
      _checking.remove(key);
      _notify();
    }
  }
}
