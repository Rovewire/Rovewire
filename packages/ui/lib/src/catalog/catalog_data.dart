import '../core/identity.dart' show SessionTarget;
import '../core/json.dart';

typedef CatalogAction = void Function(String action, Json payload);
typedef CatalogCreate = void Function(String host, String workspaceId);
typedef CatalogSelect = void Function(Json row);

final _remote = RegExp(r'^lan-[\w-]{16}-(.+)$');
final _opaque = RegExp(
  r'^(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{16,}|local-[\w-]+|null|undefined)$',
  caseSensitive: false,
);

String _name(Object? value, [String fallback = '']) {
  final text = string(value).trim();
  return text.isEmpty || _opaque.hasMatch(text) || _remote.hasMatch(text)
      ? fallback
      : text;
}

String _path(String path) {
  final normalized = path.trim().replaceAll(RegExp(r'[/\\]+'), '/');
  return normalized.length > 1 && normalized.endsWith('/')
      ? normalized.substring(0, normalized.length - 1)
      : normalized;
}

int _activity(Object? value) {
  final ms = int.tryParse('$value') ?? 0;
  return ms > 0 && ms <= 8640000000000000 ? ms : 0;
}

class CatalogAgent {
  CatalogAgent._(
    this.host,
    this.ref,
    this.label,
    this.connected,
    this.deviceId,
    this.deviceName,
    this.model,
    this.failed,
    this.next,
    this.pageState,
  );
  final String host, ref, label, deviceId, deviceName, model, next, pageState;
  final bool connected, failed;

  bool get remote => deviceId.isNotEmpty;
  bool get hasPage => next.isNotEmpty || failed;
  String get pageLabel => switch (pageState) {
    'loading' => '正在加载 $label 会话…',
    'error' => '加载失败，重试 $label',
    _ => failed ? '重试加载 $label 会话' : '加载更多 $label 会话',
  };
}

class CatalogDirectory {
  CatalogDirectory._(
    this.key,
    this.name,
    this.path,
    this.deviceName,
    this.general,
    this.remote,
  );
  final String key, name, path, deviceName;
  final bool general, remote;
  final _targets = <String, String?>{};
  bool _duplicate = false;

  Iterable<String> get hosts => _targets.keys;
  String get displayName {
    if (!_duplicate || path.isEmpty) return name;
    final parts = path.split('/');
    final parent = parts.length > 1 ? _name(parts[parts.length - 2]) : '';
    return parent.isEmpty ? name : '$name · $parent';
  }

  String get label {
    final title = _duplicate && path.isNotEmpty ? path : name;
    return remote ? '$title · $deviceName' : title;
  }

  /// A directory can have different host-local IDs for each installation.
  String? target(CatalogAgent agent) =>
      agent.connected ? _targets[agent.host] : null;

  String reason(CatalogAgent agent) {
    if (!agent.connected) return agent.remote ? '设备离线' : '未连接';
    if (!_targets.containsKey(agent.host)) return '此目录不可用';
    if (target(agent) == null) return '此目录不允许新建会话';
    return '';
  }
}

enum SessionSignal { none, running, attention, failed, completed }

/// Tool completion, a pause in streaming and an idle catalog are not turn ends.
String terminalOutcome(Json? snapshot) {
  if (snapshot == null ||
      snapshot['running'] == true ||
      string(snapshot['activeAttemptId']).isNotEmpty)
    return '';
  final rows = snapshot['rows'];
  if (rows is! List || rows.isEmpty) return '';
  final last = object(rows.last);
  return last['kind'] == 'turn' ? string(last['status']) : '';
}

class CatalogSession {
  CatalogSession._({
    required this.row,
    required this.id,
    required this.key,
    required this.agent,
    required this.directory,
    required this.workspaceId,
    required this.title,
    required this.index,
    required this.lastActivity,
    required this.now,
    required this.running,
    required this.awaiting,
    required this.pendingCount,
    required this.queueCount,
    required this.external,
    required this.readOnly,
    required this.offline,
    required this.enabled,
    required this.hasDraft,
    required this.unread,
    required this.unfinished,
    required this.outcome,
    required this.origin,
  });

  /// The callback receives this row, never a snapshot or its controls.
  final Json row;
  final CatalogAgent agent;
  final CatalogDirectory directory;
  final String id, key, workspaceId, title, outcome, origin;
  final int index, lastActivity, pendingCount, queueCount;
  final DateTime? now;
  final bool running, awaiting, external, readOnly, offline, enabled;
  final bool hasDraft, unread, unfinished;
  String _hint = '';
  String get displayTitle => _hint.isEmpty ? title : '$title $_hint';
  String get location =>
      (agent.remote ? agent.deviceName : '本机') + ' / ' + directory.displayName;
  SessionSignal get signal {
    if (offline)
      return outcome == 'failed' ? SessionSignal.failed : SessionSignal.none;
    if (awaiting) return SessionSignal.attention;
    if (running || external) return SessionSignal.running;
    if (outcome == 'failed') return SessionSignal.failed;
    if (unfinished || outcome == 'unknown') {
      return SessionSignal.attention;
    }
    return outcome == 'completed' || outcome == 'interrupted'
        ? SessionSignal.completed
        : SessionSignal.none;
  }

  String get status {
    if (row['dial'] == true)
      return awaiting
          ? '待处理 · 点击连接'
          : running
          ? '运行中 · 点击连接'
          : '在线 · 点击连接';
    if (offline && outcome == 'failed') return '连接异常';
    if (offline) return enabled ? '离线，只读快照' : '离线，暂无快照';
    if (awaiting) return pendingCount > 1 ? '待处理 $pendingCount' : '待处理';
    if (external) return '外部运行中';
    if (running) return queueCount > 0 ? '运行中 · 队列 $queueCount' : '运行中';
    if (outcome == 'failed') return '上轮失败';
    if (outcome == 'interrupted') return '已停止';
    if (outcome == 'unknown') return '状态未知';
    if (readOnly) return '只读';
    if (unfinished) return queueCount > 0 ? '排队中 $queueCount' : '未完成任务';
    if (outcome == 'completed') return '已完成';
    return '';
  }

  late final _search = [
    displayTitle,
    directory.displayName,
    directory.path,
    agent.label,
    agent.host,
    agent.deviceName,
    agent.remote ? '远端' : '本机',
    string(row['sessionId']),
  ].join('\n').toLowerCase();

  bool matches(String lowerQuery) =>
      lowerQuery.isEmpty || _search.contains(lowerQuery);

  String relativeTime([DateTime? clock]) {
    if (lastActivity <= 0) return '';
    final at = DateTime.fromMillisecondsSinceEpoch(lastActivity);
    final elapsed = (clock ?? now ?? DateTime.now()).difference(at);
    if (elapsed.inMinutes < 1) return '刚刚';
    if (elapsed.inHours < 1) return '${elapsed.inMinutes}m';
    if (elapsed.inDays < 1) return '${elapsed.inHours}h';
    if (elapsed.inDays < 7) return '${elapsed.inDays}d';
    return '${at.month}/${at.day}';
  }
}

/// Project status and catalog together. A status refresh can revoke a row
/// before its replacement page arrives. Do not retain messages or grants.
class CatalogData {
  CatalogData.fromJson(
    Json status,
    Json catalog, {
    this.activeKey,
    String? disconnectedRun,
    Map<String, Json> snapshots = const {},
    Set<String> draftKeys = const {},
    Set<String> unreadKeys = const {},
    Set<String> unfinishedKeys = const {},
    this.connected = true,
    this.loading = false,
    this.error = false,
    this.refreshing = false,
    this.busy = false,
    Map<String, String> pageStates = const {},
    this.controllerOnly = false,
    this.themeMode = 'system',
    DateTime? now,
  }) {
    final scope = _Scope(status, catalog, pageStates);
    agents = Map.unmodifiable(scope.agents);
    peerId = scope.peerId;
    peerName = scope.peerName;
    final gateway = string(object(status['gateway'])['state']);
    ready =
        connected &&
        (gateway.isEmpty ? status['ready'] == true : gateway == 'ready');
    starting = gateway == 'starting' || status.isEmpty;
    pairingAvailable = scope.localId.isNotEmpty;
    managed = status['connections'] is Json;
    canImport = object(catalog['importScopes']).isNotEmpty && !managed;
    canAdd = managed || catalog['importScopes'] is Json;
    final groups = <String, CatalogDirectory>{};
    final byWorkspace = <(String, String), CatalogDirectory>{};
    final denied = <(String, String)>{};
    final invalidPages = <String>{};
    for (final row in objects(catalog['workspaces'])) {
      final host = string(row['host']), wid = string(row['workspaceId']);
      final agent = agents[host];
      if (agent == null || wid.isEmpty) continue;
      final pair = (host, wid);
      // The service deliberately marks cached peer directories as unreadable.
      // They retain display metadata only while the share remains in scope.
      final cachedPeer =
          agent.remote && !agent.connected && row['offline'] == true;
      if (!scope.allows(row, agent) || row['canRead'] == false && !cachedPeer) {
        denied.add(pair);
        invalidPages.add(host);
      }
    }
    for (final row in objects(catalog['workspaces'])) {
      final host = string(row['host']), wid = string(row['workspaceId']);
      final agent = agents[host];
      final pair = (host, wid);
      if (agent == null || wid.isEmpty || denied.contains(pair)) continue;
      final dir = _directory(groups, row, agent, wid);
      final previous = byWorkspace[pair];
      if (previous != null) previous._targets[host] = null;
      byWorkspace[pair] = dir;
      dir._targets[host] =
          previous == null &&
              !dir._targets.containsKey(host) &&
              row['canCreate'] == true &&
              row['canRead'] == true &&
              row['canContinue'] != false &&
              row['offline'] != true &&
              SessionTarget(row).trustedBy(status)
          ? wid
          : null;
    }
    directories = List.unmodifiable(groups.values);
    final rows = <CatalogSession>[];
    final untitled = <(String, String), List<CatalogSession>>{};
    final seen = <String>{};
    final active = snapshots[activeKey];
    final activeTarget = active == null ? null : SessionTarget(active);
    final source = objects(catalog['sessions']);
    // A later page may include the persisted version of an earlier temporary
    // session. Prefer the native row only for the same scope and binding.
    late final persisted = {
      for (final row in source)
        if (string(row['nativeHandle']).isNotEmpty &&
            string(row['boundKey']).isNotEmpty)
          string(row['boundKey']): row,
    };
    for (final row in source) {
      final host = string(row['host']), wid = string(row['workspaceId']);
      final agent = agents[host];
      if (agent == null) continue;
      if (!scope.allows(row, agent) || denied.contains((host, wid))) {
        invalidPages.add(host);
        continue;
      }
      final target = SessionTarget(row);
      if (row['ephemeral'] == true &&
          target.handle.isEmpty &&
          target.sessionId.isNotEmpty &&
          target.key.isNotEmpty) {
        final replacement = persisted[target.key];
        if (replacement != null && target.matches(replacement)) continue;
      }
      final dir =
          byWorkspace[(host, wid)] ??
          _directory(groups, row, agent, wid, fallback: true);
      final native = target.handle;
      final sessionId = target.sessionId;
      // A successful bind can precede the next catalog refresh. Highlight
      // only the active binding of this exact native history. Keep the
      // original unbound row intact for the controller's freshness check.
      final justBound =
          target.key.isEmpty &&
          native.isNotEmpty &&
          active != null &&
          activeTarget != null &&
          activeTarget.key == activeKey &&
          activeTarget.sameBinding(active) &&
          target.matches(active) &&
          (sessionId.isEmpty || sessionId == activeTarget.sessionId);
      final key = justBound ? activeTarget.key : target.key;
      final id = identity([
        host,
        agent.ref,
        wid,
        agent.deviceId,
        string(row['shareId']),
        if (native.isNotEmpty)
          'n:$native'
        else if (key.isNotEmpty)
          'b:$key'
        else if (sessionId.isNotEmpty)
          's:$sessionId'
        else
          'i:${rows.length}',
      ]);
      if (!seen.add(id)) continue;
      final cached = key.isEmpty ? null : snapshots[key];
      final exact = cached != null && (justBound || target.sameBinding(cached));
      // Inactive bindings are not subscribed. Prefer a fresh catalog state.
      final live = exact && (key == activeKey || row['catalogState'] == null)
          ? cached
          : null;
      final dial =
          ready &&
          agent.remote &&
          row['dial'] == true &&
          string(row['mark']).isNotEmpty;
      final offline =
          !dial && (!ready || !agent.connected || row['offline'] == true);
      final summary = object(live?['summary']);
      final count = live == null
          ? integer(row['pendingCount'])
          : integer(summary['count'], objects(live['pending']).length);
      final awaiting =
          count > 0 ||
          (live == null
              ? row['awaiting'] == true
              : summary['count'] == null &&
                    (strings(
                          summary['kinds'] ?? live['pendingKinds'],
                        ).isNotEmpty ||
                        [
                          'blocking',
                          'claimable',
                          'unclaimed',
                        ].any((k) => summary[k] == true)));
      final queue = live == null
          ? integer(row['queueCount'])
          : objects(live['queue']).length;
      final mode = live?['mode'] ?? row['mode'];
      final external =
          (live?['occupancy'] ?? row['occupancy']) == 'external_locked' ||
          (mode == 'read' && row['catalogState'] == 'busy');
      final readOnly = offline || external || mode == 'read';
      final running = !offline && (live ?? row)['running'] == true;
      final lostRun =
          row['running'] == true ||
          key.isNotEmpty &&
              (key == disconnectedRun ||
                  key == activeKey && cached?['running'] == true);
      final connectionError =
          lostRun &&
          (gateway == 'error' ||
              agent.failed ||
              !connected && error && !loading);
      final marked = key.isNotEmpty && (cached == null || exact);
      final title = string(row['title']).trim();
      final fallback = exact ? string(cached['title']).trim() : '';
      final time = _activity(live?['lastActivity']);
      final base = _activity(row['lastActivity']);
      final outcome = live == null
          ? string(row['turnOutcome'])
          : terminalOutcome(live);
      final session = CatalogSession._(
        row: offline ? {...row, 'offline': true} : row,
        id: id,
        key: key,
        agent: agent,
        directory: dir,
        workspaceId: wid,
        title: title.isNotEmpty
            ? title
            : fallback.isNotEmpty
            ? fallback
            : '新会话',
        index: rows.length,
        now: now,
        lastActivity: time > 0
            ? time
            : base > 0
            ? base
            : exact
            ? _activity(cached['lastActivity'])
            : 0,
        running: running,
        awaiting: !offline && awaiting,
        pendingCount: count,
        queueCount: offline ? 0 : queue,
        external: !offline && external,
        readOnly: readOnly,
        offline: offline,
        enabled:
            dial ||
            (offline
                ? exact || agent.remote && row['recent'] != null
                : target.valid && target.trustedBy(status)),
        hasDraft: marked && draftKeys.contains(key),
        unread: marked && key != activeKey && unreadKeys.contains(key),
        unfinished:
            !offline &&
            (running ||
                awaiting ||
                queue > 0 ||
                marked && unfinishedKeys.contains(key)),
        outcome: offline
            ? connectionError
                  ? 'failed'
                  : ''
            : outcome,
        origin: string(
          object(live?['forkedFrom'] ?? row['forkedFrom'])['title'],
        ),
      );
      rows.add(session);
      if (session.title == '新会话') {
        (untitled[(host, dir.key)] ??= []).add(session);
      }
    }
    for (final group in untitled.values.where((g) => g.length > 1)) {
      group.sort((a, b) => a.id.compareTo(b.id));
      for (final (i, s) in group.indexed) {
        s._hint = '#${(i + 1).toString().padLeft(2, '0')}';
      }
    }
    final names = <(bool, String), CatalogDirectory>{};
    for (final dir in groups.values) {
      final previous = names[(dir.remote, dir.name.toLowerCase())];
      if (previous != null) previous._duplicate = dir._duplicate = true;
      names[(dir.remote, dir.name.toLowerCase())] = dir;
    }
    sessions = List.unmodifiable(rows);
    activeRow = activeKey == null
        ? null
        : rows.where((item) => item.key == activeKey).firstOrNull;
    pages = List.unmodifiable(
      agents.values.where((a) => a.hasPage && !invalidPages.contains(a.host)),
    );
  }

  final String? activeKey;
  final bool connected, loading, error, refreshing, busy;
  final bool controllerOnly;
  final String themeMode;
  late final bool ready, starting, managed, canImport, canAdd, pairingAvailable;
  late final String peerId, peerName;
  late final Map<String, CatalogAgent> agents;
  late final List<CatalogSession> sessions;
  late final CatalogSession? activeRow;
  late final List<CatalogDirectory> directories;
  late final List<CatalogAgent> pages;

  bool get canCreate => ready && !error && !loading && !busy;
  bool get needsAgent => ready && !loading && !error && agents.isEmpty;
  bool get requiresHostSetup =>
      needsAgent && (controllerOnly ? !pairingAvailable : !managed);
  String get remoteNotice {
    if (!pairingAvailable) return '当前服务未提供配对，请查看连接诊断。';
    return peerId.isEmpty ? '连接其他电脑，使用已授权的工作区和会话。' : '暂无可用的远程工作区，请检查设备连接和授权。';
  }

  String get notice {
    if (!connected) return '连接已断开，正在重连…';
    if (starting) return '正在连接本机服务…';
    if (!ready) return '本机服务不可用，请查看连接诊断。';
    if (error) return '目录刷新失败';
    if (loading) return '正在加载会话目录…';
    if (needsAgent && controllerOnly) return remoteNotice;
    if (needsAgent)
      return managed ? '连接本机 Agent 后，即可添加工作区并开始会话。' : '暂无可用的 Agent。';
    return '';
  }
}

CatalogDirectory _directory(
  Map<String, CatalogDirectory> groups,
  Json row,
  CatalogAgent agent,
  String wid, {
  bool fallback = false,
}) {
  final general = wid.isEmpty;
  final path = _path(
    string(
      row['path'],
      string(row['root'], wid.contains('/') || wid.contains('\\') ? wid : ''),
    ),
  );
  final group = string(row['groupId']), share = string(row['shareId']);
  final label = fallback
      ? ''
      : string(row['label']).replaceFirst(RegExp(r'^[^/\s]+\s*/\s*'), '');
  final name = general
      ? '通用会话'
      : [
              if (path.isNotEmpty) path.split('/').last,
              if (!fallback) ...[
                string(row['name']),
                string(row['title']),
                label,
              ],
              if (!agent.remote && path.isEmpty) wid,
            ]
            .map((s) => _name(s))
            .firstWhere(
              (s) =>
                  s.isNotEmpty &&
                  (!agent.remote ||
                      ![
                        agent.deviceId,
                        share,
                        group,
                        agent.ref,
                        wid,
                      ].contains(s)),
              orElse: () => agent.remote ? '远端工作区' : '本地工作区',
            );
  final base = general
      ? 'general'
      : group.isNotEmpty
      ? 'group:$group'
      : share.isNotEmpty
      ? 'share:$share'
      : path.isNotEmpty
      ? 'path:$path'
      : agent.remote || _opaque.hasMatch(wid)
      ? 'workspace:$wid'
      : 'name:${name.toLowerCase()}';
  final key = identity([agent.deviceId, base]);
  return groups.putIfAbsent(
    key,
    () => CatalogDirectory._(
      key,
      name,
      path,
      agent.deviceName,
      general,
      agent.remote,
    ),
  );
}

class _Scope {
  _Scope(Json status, Json catalog, Map<String, String> pageStates) {
    final lan = object(status['lan']);
    final local = object(lan['local']);
    final peers = remotePeers(lan);
    localId = string(local['id']);
    peerId = peers.map((p) => string(p['id'])).join(',');
    peerName = peers.length > 1
        ? '远端设备'
        : _name(peers.firstOrNull?['name'], '远端设备');
    final dirs = object(status['connections'])['directories'];
    if (dirs is List) {
      visible = {
        for (final d in objects(dirs))
          if (d['offline'] != true) string(d['id']): _path(string(d['path'])),
      };
    }
    final pages = object(catalog['hosts']);
    final source = object(status['agents'] ?? status['hosts'] ?? pages);
    for (final host in source.keys) {
      final agent = object(source[host]), info = object(pages[host]);
      final ref = string(agent['hostRef']);
      if (host.isEmpty || info['hostRef'] != null && ref != info['hostRef'])
        continue;
      final remoteId = _remote.firstMatch(host)?.group(1);
      final device = string(agent['deviceId']);
      final peer = remotePeer(lan, device);
      if (remoteId != null) {
        final grants = objects(
          peer['workspaces'],
        ).map((g) => string(g['id'])).toSet();
        if (peer.isEmpty || remoteId != agent['agentId']) continue;
        final authorized = <String, String?>{};
        for (final share in objects(agent['shares'])) {
          final wid = string(share['workspaceId']),
              id = string(share['shareId']);
          authorized[wid] =
              !authorized.containsKey(wid) &&
                  id.isNotEmpty &&
                  grants.contains(id)
              ? id
              : null;
        }
        if (!authorized.values.any((v) => v != null)) continue;
        shares[host] = authorized;
      } else if (device.isNotEmpty && device != localId) {
        continue;
      }
      final online =
          agent['offline'] != true &&
          info['state'] != 'offline' &&
          (remoteId == null || peer['state'] == 'connected') &&
          (agent['connected'] == true ||
              identical(source, pages) && agent['state'] == 'ready');
      final model =
          agent['catalogModel'] ??
          (agent['credentials'] is bool ? status['model'] : null);
      agents[host] = CatalogAgent._(
        host,
        ref,
        _name(
          agent['label'],
          _name(info['label'], _name(remoteId ?? host, 'Agent').toUpperCase()),
        ),
        online,
        remoteId == null ? '' : device,
        remoteId == null
            ? _name(local['name'], '本机')
            : peers.length > 1
            ? '${_name(peer['name'], '远端设备')} · ${device.substring(0, device.length.clamp(0, 6))}'
            : peerName,
        string(model),
        info['state'] == 'error',
        online && info['state'] == 'ready' && info['hasMore'] == true
            ? string(info['next'])
            : '',
        pageStates[host] ?? '',
      );
    }
  }
  final agents = <String, CatalogAgent>{};
  final shares = <String, Map<String, String?>>{};
  Map<String, String>? visible;
  late final String peerId, peerName, localId;

  bool allows(Json row, CatalogAgent agent) {
    if (row['hostRef'] != agent.ref || agent.ref.isEmpty) return false;
    final id = string(row['workspaceId']);
    if (agent.remote) {
      final share = shares[agent.host]?[id];
      return share != null &&
          row['shareId'] == share &&
          row['deviceId'] == agent.deviceId &&
          row['agentId'] == _remote.firstMatch(agent.host)?.group(1);
    }
    if (row['shareId'] != null ||
        row['deviceId'] != null && row['deviceId'] != localId)
      return false;
    final path = visible?[id];
    return visible == null ||
        path != null &&
            (path.isEmpty ||
                row['path'] == null ||
                path == _path(string(row['path'])));
  }
}
