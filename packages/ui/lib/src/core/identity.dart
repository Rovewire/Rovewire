import 'json.dart';
import 'channel.dart';
import 'transcript.dart';

/// Stable application identities are distinct from the transient subscription,
/// which is scoped to one service instance and one binding.
class SessionTarget {
  SessionTarget(Json row)
    : host = string(row['host']),
      hostRef = string(row['hostRef']),
      workspaceId = string(row['workspaceId']),
      key = string(row['key'], string(row['boundKey'])),
      sessionId = string(row['sessionId']),
      bindingInstance = string(row['bindingInstance']),
      handle = string(row['nativeHandle']),
      deviceId = string(row['deviceId']),
      deviceInstance = string(row['deviceInstance']),
      agentId = string(row['agentId']),
      shareId = string(row['shareId']),
      readOnly = row['mode'] == 'read';
  final String host,
      hostRef,
      workspaceId,
      key,
      sessionId,
      bindingInstance,
      handle,
      deviceId,
      deviceInstance,
      agentId,
      shareId;
  final bool readOnly;
  bool get remote => deviceId.isNotEmpty || host.startsWith('lan-');
  bool get valid =>
      host.isNotEmpty &&
      hostRef.isNotEmpty &&
      workspaceId.isNotEmpty &&
      (handle.isNotEmpty || key.isNotEmpty && sessionId.isNotEmpty);
  // Persist the stable address only. A new catalog must re-authorize a
  // restore. The peer process identity belongs to the live binding.
  Json get pointer => {
    'host': host,
    'hostRef': hostRef,
    'workspaceId': workspaceId,
    'mode': readOnly ? 'read' : 'continue',
    if (key.isNotEmpty) 'boundKey': key,
    if (sessionId.isNotEmpty) 'sessionId': sessionId,
    if (bindingInstance.isNotEmpty) 'bindingInstance': bindingInstance,
    if (handle.isNotEmpty) 'nativeHandle': handle,
    if (deviceId.isNotEmpty) 'deviceId': deviceId,
    if (agentId.isNotEmpty) 'agentId': agentId,
    if (shareId.isNotEmpty) 'shareId': shareId,
  };

  bool sameSpace(Json v) =>
      v['host'] == host &&
      v['hostRef'] == hostRef &&
      v['workspaceId'] == workspaceId &&
      string(v['deviceId']) == deviceId &&
      string(v['shareId']) == shareId &&
      string(v['agentId']) == agentId;

  bool matches(Json v) =>
      sameSpace(v) &&
      (handle.isNotEmpty
          ? v['nativeHandle'] == handle
          : v['sessionId'] == sessionId &&
                string(v['key'], string(v['boundKey'])) == key);

  /// The catalog omits the history handle before a new session is persisted.
  /// Only the issuing service instance can identify it by the bound pair.
  bool matchesTemporaryRow(Json row, String instance) =>
      bindingInstance.isNotEmpty &&
      bindingInstance == instance &&
      row['ephemeral'] == true &&
      string(row['nativeHandle']).isEmpty &&
      sameSpace(row) &&
      key.isNotEmpty &&
      sessionId.isNotEmpty &&
      row['boundKey'] == key &&
      row['sessionId'] == sessionId;

  bool sameBinding(Json v) =>
      sameSpace(v) &&
      (!remote || string(v['deviceInstance']) == deviceInstance) &&
      key.isNotEmpty &&
      sessionId.isNotEmpty &&
      v['key'] == key &&
      v['sessionId'] == sessionId &&
      (v['bindingId'] == null || v['bindingId'] == key) &&
      (handle.isEmpty || v['nativeHandle'] == handle);

  /// A projection can only reduce affordances. Every request still crosses
  /// the service grant checks.
  bool trustedBy(Json status) {
    final agent = object(object(status['agents'] ?? status['hosts'])[host]);
    if (agent['hostRef'] != hostRef ||
        agent['offline'] == true ||
        agent['connected'] != true)
      return false;
    if (!remote) {
      final connections = object(status['connections']);
      if (!connections.containsKey('directories')) return true;
      final grants = objects(
        connections['directories'],
      ).where((entry) => entry['id'] == workspaceId);
      return grants.length == 1 && grants.single['offline'] != true;
    }
    final peer = remotePeer(object(status['lan']), deviceId);
    if (peer.isEmpty ||
        peer['state'] != 'connected' ||
        peer['id'] != deviceId ||
        agent['deviceId'] != deviceId ||
        (deviceInstance.isNotEmpty &&
            agent['deviceInstance'] != deviceInstance) ||
        agent['agentId'] != agentId ||
        shareId.isEmpty ||
        agentId.isEmpty)
      return false;
    final shares = objects(
      agent['shares'],
    ).where((r) => r['workspaceId'] == workspaceId);
    return shares.length == 1 &&
        shares.single['shareId'] == shareId &&
        objects(peer['workspaces']).any((r) => r['id'] == shareId);
  }

  Json? _installation(Json status) {
    final installations =
        objects(object(status['connections'])['installations']).where(
          (v) =>
              v['agent'] == host &&
              (v['selected'] == true || v['connected'] == true),
        );
    return installations.length == 1 ? installations.single : null;
  }

  // Managed registrations get a new hostRef on every launch. Only a
  // persisted native history on one selected installation survives it.
  bool _managedHistory(Json? source) =>
      !remote &&
      handle.isNotEmpty &&
      source?['selected'] == true &&
      source?['enabled'] == true &&
      source?['missing'] != true &&
      source?['ignored'] != true &&
      string(source?['id']).isNotEmpty;

  SessionTarget forRestore(Json status) {
    final source = _installation(status);
    final live = object(object(status['agents'])[host]);
    final ref = string(live['hostRef']);
    if (!_managedHistory(source) ||
        source?['connected'] != true ||
        live['connected'] != true ||
        ref.isEmpty ||
        ref == hostRef)
      return this;
    // Never re-use the previous process's binding or session id.
    return SessionTarget({
      'host': host,
      'hostRef': ref,
      'workspaceId': workspaceId,
      'nativeHandle': handle,
      'mode': readOnly ? 'read' : 'continue',
    });
  }

  Map<String, String> mergedDrafts(Json status, Json snapshot) {
    if (!remote || handle.isEmpty || !trustedBy(status)) return {};
    final prefix = RegExp(r'^lan-[A-Za-z0-9_-]{16}-');
    if (!prefix.hasMatch(host) || !prefix.hasMatch(hostRef)) return {};
    final prior = <String, String>{};
    for (final source in objects(snapshot['draftSources'])) {
      final from = string(source['prefix']);
      final label = string(source['label']);
      if (from.length != 21 || !prefix.hasMatch(from) || label.isEmpty)
        continue;
      final target = SessionTarget({
        ...pointer,
        'host': host.replaceFirst(prefix, from),
        'hostRef': hostRef.replaceFirst(prefix, from),
      });
      prior[target.localKey(status)] = label;
    }
    return prior;
  }

  String localKey(Json status) {
    final source = _installation(status);
    final installation = string(source?['id']);
    final local = string(object(object(status['lan'])['local'])['id']);
    return identity([
      local,
      deviceId,
      shareId,
      host,
      _managedHistory(source) ? 'managed' : hostRef,
      installation,
      workspaceId,
      handle.isEmpty ? 'session' : 'history',
      handle.isEmpty ? sessionId : handle,
    ]);
  }
}

class SessionSnapshot {
  factory SessionSnapshot(
    Json data, {
    TranscriptRestrictions restrictions = const TranscriptRestrictions(),
  }) {
    final (value, next) = restrictions.apply(data);
    return SessionSnapshot._(value, next);
  }

  SessionSnapshot._(this.value, this.restrictions)
    : target = SessionTarget(value),
      _content = Object() {
    if (!target.valid ||
        target.key.isEmpty ||
        target.sessionId.isEmpty ||
        !target.sameBinding(value) ||
        !const {'read', 'continue', 'start'}.contains(value['mode']) ||
        value['rows'] is! List ||
        value['generation'] is! int ||
        string(value['viewId']).isEmpty ||
        string(value['epoch']).isEmpty) {
      throw const ClientFailure('invalid_response');
    }
  }
  // A generation is an ordering watermark. Advancing it does not, by
  // itself, change any visible field or grant. Preserve the independent
  // content identity without retaining a chain of previous snapshots.
  SessionSnapshot._advance(SessionSnapshot old, int generation)
    : value = {...old.value, 'generation': generation},
      target = old.target,
      restrictions = old.restrictions,
      _content = old._content;

  final Json value;
  final TranscriptRestrictions restrictions;
  final SessionTarget target;
  final Object _content;
  bool sameContent(SessionSnapshot? other) =>
      identical(_content, other?._content);
  // Drafts and their cursor are local to the transcript. Unknown fields,
  // tools, grants and attempt changes must also update the surrounding UI.
  bool onlyDraftsChanged(SessionSnapshot old) {
    if (!running ||
        !old.running ||
        !identical(value['rows'], old.value['rows']) ||
        value.length != old.value.length)
      return false;
    for (final key in value.keys) {
      if (!old.value.containsKey(key)) return false;
      if (key == 'generation' || key == 'drafts') continue;
      if (key == 'live') {
        final a = value[key], b = old.value[key];
        if (a is Json &&
            b is Json &&
            a['epoch'] == b['epoch'] &&
            a.keys.every((k) => k == 'epoch' || k == 'after') &&
            b.keys.every((k) => k == 'epoch' || k == 'after'))
          continue;
      }
      if (!_sameJson(value[key], old.value[key])) return false;
    }
    return true;
  }

  String get key => target.key;
  int get generation => integer(value['generation']);
  String get title => string(value['title'], '新会话');
  bool get running => value['running'] == true;
  bool get writable =>
      !target.readOnly &&
      value['offline'] != true &&
      value['occupancy'] != 'external_locked';
  bool supports(String operation) {
    final flag = object(
      object(object(value['capabilities'])['operations'])[operation],
    )['enabled'];
    if (flag is bool) return flag;
    return strings(value['features']).contains(operation);
  }

  bool sameContext(Json next) =>
      target.sameBinding(next) &&
      next['viewId'] == value['viewId'] &&
      next['epoch'] == value['epoch'] &&
      next['mode'] == value['mode'];

  bool sameView(Json next) =>
      sameContext(next) &&
      object(next['permissions'])['current'] ==
          object(value['permissions'])['current'];

  bool _olderStream(Json next) {
    final before = object(value['live']), after = object(next['live']);
    if (string(before['epoch']).isEmpty ||
        before['epoch'] != after['epoch'] ||
        value['activeAttemptId'] != next['activeAttemptId'] ||
        object(value['controls'])['turn_id'] !=
            object(next['controls'])['turn_id']) {
      return false;
    }
    final from = BigInt.tryParse(string(before['after']));
    final to = BigInt.tryParse(string(after['after']));
    return from != null && to != null && to < from;
  }

  static final _tag = RegExp(
    r'^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$',
  );
  String get rowsTag {
    final tag = string(value['rowsTag']);
    final local =
        value['rowsScope'] == 'local' &&
        target.deviceInstance.isEmpty &&
        target.shareId.isEmpty;
    return (target.remote || local) && _tag.hasMatch(tag) ? tag : '';
  }

  SessionSnapshot refresh(Json next) {
    if (!target.sameBinding(next)) throw const ClientFailure('changed');
    if (integer(next['generation'], -1) < generation) return this;
    if (target.readOnly && next['mode'] != 'read')
      throw const ClientFailure('grant_denied');
    final reuse = next['rowsUnchanged'] == true;
    if (reuse &&
        (!sameView(next) ||
            rowsTag.isEmpty ||
            next['rowsTag'] != rowsTag ||
            next['rowsScope'] != value['rowsScope'] ||
            next['cut'] != value['cut'] ||
            next.containsKey('rows'))) {
      throw const ClientFailure('missing_window');
    }
    if (!sameView(next)) {
      final sameHistory =
          next['viewId'] == value['viewId'] && next['epoch'] == value['epoch'];
      return SessionSnapshot(
        next,
        restrictions: sameHistory
            ? restrictions
            : const TranscriptRestrictions(),
      );
    }
    if (_olderStream(next)) return this;

    // Streaming acknowledgements often carry a fresh copy of exactly the
    // same history. Keep its identity for the timeline projection, but never
    // reuse live fields or rely on a cursor alone to detect edited rows.
    SessionSnapshot update(Json incoming) {
      final (data, visibility) = restrictions.apply(
        incoming,
        reuseRows: identical(incoming['rows'], value['rows']),
      );
      if (data['cut'] == value['cut'] &&
          data['next'] == value['next'] &&
          _sameJson(value['rows'], data['rows'])) {
        final latest = {...data, 'rows': value['rows']};
        // The stream cursor usually moves on every cut. Avoid a second
        // full comparison before checking which surfaces need repainting.
        if (!_sameJson(value['live'], latest['live'])) {
          return SessionSnapshot._(latest, visibility);
        }
        final number = latest['generation'];
        if (number is int && number != generation) {
          if (_sameJson(value, {...latest, 'generation': generation})) {
            return SessionSnapshot._advance(this, number);
          }
        } else if (_sameJson(value, latest)) {
          return this;
        }
        return SessionSnapshot._(latest, visibility);
      }
      return SessionSnapshot._(data, visibility);
    }

    if (reuse) {
      // The tag covers the newest window only. Preserve the reader's earlier
      // pages and gaps without scanning them on every streaming update.
      final restored = {...next, 'rows': value['rows']}
        ..remove('rowsUnchanged');
      if (value['expandedHistory'] == true) {
        for (final field in ['next', 'hasMore', 'expandedHistory']) {
          restored[field] = value[field];
        }
      }
      return update(restored);
    }
    if (next['hasMore'] != true ||
        value['expandedHistory'] != true ||
        next['rows'] is! List) {
      return update(next);
    }
    final floor = BigInt.tryParse(string(next['next']));
    final oldCut = BigInt.tryParse(string(value['cut']));
    final newCut = BigInt.tryParse(string(next['cut']));
    if (floor == null ||
        oldCut == null ||
        newCut == null ||
        oldCut < floor ||
        oldCut > newCut)
      return update(next);
    final prior = objects(value['rows'])
        .where((v) {
          final cursor = BigInt.tryParse(string(v['cursor']));
          return cursor != null && cursor < floor;
        })
        .map((row) {
          if (row['kind'] == 'historyGap' &&
              (BigInt.tryParse(string(row['until'])) ?? floor) > floor) {
            return {...row, 'until': floor.toString()};
          }
          return row;
        });
    if (prior.isEmpty) return update(next);
    return update({
      ...next,
      'rows': [...prior, ...objects(next['rows'])],
      'next': value['next'],
      'hasMore': value['hasMore'],
      'expandedHistory': true,
    });
  }

  SessionSnapshot withHistory(Json window) => SessionSnapshot({
    ...value,
    for (final field in ['rows', 'next', 'hasMore', 'expandedHistory'])
      field: window[field],
  }, restrictions: restrictions);

  // R3 pages only echo a cut. Never ignore an explicit scope supplied by a
  // newer service, even if two views happen to share that cut.
  bool acceptsPage(Json page) =>
      page['cut'] == value['cut'] &&
      const [
        'key',
        'bindingId',
        'sessionId',
        'epoch',
        'viewId',
        'mode',
        'host',
        'hostRef',
        'workspaceId',
        'deviceId',
        'deviceInstance',
        'shareId',
        'agentId',
        'nativeHandle',
      ].every(
        (field) => !page.containsKey(field) || page[field] == value[field],
      );

  SessionSnapshot prepend(Json page) {
    if (!acceptsPage(page) ||
        page['rows'] is! List ||
        page['hasMore'] is! bool ||
        (page['hasMore'] == true &&
            (page['next'] == value['next'] || string(page['next']).isEmpty))) {
      throw const ClientFailure('stale_cursor');
    }
    final first = BigInt.tryParse(string(value['next']));
    final floor = page['hasMore'] == true
        ? BigInt.tryParse(string(page['next']))
        : BigInt.one;
    final rows = objects(page['rows']);
    if (first == null ||
        floor == null ||
        floor < BigInt.one ||
        floor >= first ||
        rows.any((row) {
          final cursor = BigInt.tryParse(string(row['cursor']));
          return cursor == null || cursor < floor || cursor >= first;
        }))
      throw const ClientFailure('stale_cursor');
    return withHistory({
      'rows': [...rows, ...objects(value['rows'])],
      'next': page['next'],
      'hasMore': page['hasMore'] == true,
      'expandedHistory': true,
    });
  }
}

// Only compare JSON that came over the wire. If a value is unusually deep,
// fall back to rebuilding the projection rather than recursing indefinitely.
bool _sameJson(Object? a, Object? b, [int depth = 0]) {
  if (identical(a, b)) return true;
  if (depth >= 32) return false;
  if (a is List && b is List) {
    if (a.length != b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (!_sameJson(a[i], b[i], depth + 1)) return false;
    }
    return true;
  }
  if (a is Json && b is Json) {
    if (a.length != b.length) return false;
    for (final key in a.keys) {
      final item = a[key];
      if (item == null && !b.containsKey(key)) return false;
      if (!_sameJson(item, b[key], depth + 1)) return false;
    }
    return true;
  }
  return a == b && a.runtimeType == b.runtimeType;
}
