import 'json.dart';
import 'channel.dart';

/// Stable application identities are distinct from the transient subscription,
/// which is scoped to one service instance and one binding.
class SessionTarget {
  SessionTarget(Json row)
    : host = string(row['host']),
      hostRef = string(row['hostRef']),
      workspaceId = string(row['workspaceId']),
      key = string(row['key'], string(row['boundKey'])),
      sessionId = string(row['sessionId']),
      handle = string(row['nativeHandle']),
      deviceId = string(row['deviceId']),
      agentId = string(row['agentId']),
      shareId = string(row['shareId']),
      readOnly = row['mode'] == 'read';
  final String host,
      hostRef,
      workspaceId,
      key,
      sessionId,
      handle,
      deviceId,
      agentId,
      shareId;
  final bool readOnly;
  bool get remote => deviceId.isNotEmpty || host.startsWith('lan-');
  bool get valid =>
      host.isNotEmpty &&
      hostRef.isNotEmpty &&
      workspaceId.isNotEmpty &&
      (handle.isNotEmpty || key.isNotEmpty && sessionId.isNotEmpty);
  Json get pointer => {
    'host': host,
    'hostRef': hostRef,
    'workspaceId': workspaceId,
    'mode': readOnly ? 'read' : 'continue',
    if (key.isNotEmpty) 'boundKey': key,
    if (sessionId.isNotEmpty) 'sessionId': sessionId,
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

  bool sameBinding(Json v) =>
      sameSpace(v) &&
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
    if (!remote) return true;
    final peer = object(object(status['lan'])['peer']);
    if (peer['role'] != 'controller' ||
        peer['state'] != 'connected' ||
        peer['id'] != deviceId ||
        agent['deviceId'] != deviceId ||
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

  String localKey(Json status) {
    final installations =
        objects(object(status['connections'])['installations']).where(
          (v) =>
              v['agent'] == host &&
              (v['selected'] == true || v['connected'] == true),
        );
    final installation = installations.length == 1
        ? string(installations.single['id'])
        : '';
    final local = string(object(object(status['lan'])['local'])['id']);
    return identity([
      local,
      deviceId,
      shareId,
      host,
      hostRef,
      installation,
      workspaceId,
      handle.isEmpty ? 'session' : 'history',
      handle.isEmpty ? sessionId : handle,
    ]);
  }
}

class SessionSnapshot {
  SessionSnapshot(this.value) : target = SessionTarget(value) {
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
  final Json value;
  final SessionTarget target;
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

  bool sameView(Json next) =>
      target.sameBinding(next) &&
      next['viewId'] == value['viewId'] &&
      next['epoch'] == value['epoch'] &&
      next['mode'] == value['mode'];

  SessionSnapshot refresh(Json next) {
    if (!target.sameBinding(next)) throw const ClientFailure('changed');
    if (target.readOnly && next['mode'] != 'read')
      throw const ClientFailure('grant_denied');
    if (integer(next['generation'], -1) < generation) return this;
    final snapshot = SessionSnapshot(next);
    if (!sameView(next) ||
        next['hasMore'] != true ||
        value['expandedHistory'] != true)
      return snapshot;
    final floor = BigInt.tryParse(string(next['next']));
    final oldCut = BigInt.tryParse(string(value['cut']));
    final newCut = BigInt.tryParse(string(next['cut']));
    if (floor == null ||
        oldCut == null ||
        newCut == null ||
        oldCut < floor ||
        oldCut > newCut)
      return snapshot;
    final prior = objects(value['rows']).where((v) {
      final cursor = BigInt.tryParse(string(v['cursor']));
      return cursor != null && cursor < floor;
    });
    if (prior.isEmpty) return snapshot;
    return SessionSnapshot({
      ...next,
      'rows': [...prior, ...objects(next['rows'])],
      'next': value['next'],
      'hasMore': value['hasMore'],
      'expandedHistory': true,
    });
  }

  SessionSnapshot prepend(Json page) {
    if (page['cut'] != value['cut'] ||
        page['rows'] is! List ||
        (page['hasMore'] == true &&
            (page['next'] == value['next'] || string(page['next']).isEmpty))) {
      throw const ClientFailure('stale_cursor');
    }
    final first = BigInt.tryParse(string(value['next']));
    final rows = objects(page['rows']);
    if (first == null ||
        rows.any((row) {
          final cursor = BigInt.tryParse(string(row['cursor']));
          return cursor == null || cursor >= first;
        }))
      throw const ClientFailure('stale_cursor');
    return SessionSnapshot({
      ...value,
      'rows': [...rows, ...objects(value['rows'])],
      'next': page['next'],
      'hasMore': page['hasMore'] == true,
      'expandedHistory': true,
    });
  }
}
