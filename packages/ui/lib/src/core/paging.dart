part of 'directory.dart';

const _pageSize = 50;

bool _expired(String code) =>
    code == 'stale_cursor' || code == 'cursor_expired';

bool _lostScope(ClientFailure error) =>
    error.revoked || error.code == 'scope_changed';

Json _hostInfo(Json catalog, String host) =>
    object(object(catalog['hosts'])[host]);

/// R3 returns all workspace grants on every slice. Capture their values, not
/// references to a status map that can change while a request is outstanding.
String? _scope(Json status, String host, Json info, List<Json> spaces) {
  final ref = string(info['hostRef']);
  final agent = object(object(status['agents'] ?? status['hosts'])[host]);
  if (ref.isEmpty ||
      agent['hostRef'] != ref ||
      agent['connected'] != true ||
      agent['offline'] == true)
    return null;
  final directories = objects(object(status['connections'])['directories']);
  final grants = <String>[];
  final workspaceIds = <String>{};
  for (final row in spaces) {
    final target = SessionTarget(row);
    if (target.host != host ||
        target.hostRef != ref ||
        target.workspaceId.isEmpty ||
        !workspaceIds.add(target.workspaceId) ||
        !target.trustedBy(status))
      return null;
    final path = target.remote
        ? ''
        : string(
            directories
                .where((d) => d['id'] == target.workspaceId)
                .firstOrNull?['path'],
          );
    if (path.isNotEmpty && row['path'] != null && row['path'] != path)
      return null;
    grants.add(
      jsonEncode([
        target.localKey(status),
        target.agentId,
        path,
        row['groupId'],
        row['path'],
        row['canRead'],
        row['canContinue'],
        row['canCreate'],
        row['canBrowseFiles'],
        row['offline'],
      ]),
    );
  }
  return jsonEncode([status['instance'], ref, grants..sort()]);
}

/// One host, one grant set, one cursor chain. A replacement stays private
/// until the complete requested depth has been verified.
class _HostBatch {
  _HostBatch(this.host, this.spaces, this.scope);
  final String host, scope;
  final List<Json> spaces;
  late Json info;
  final _tokens = <String>{};
  final _rows = <(String, String, String), Json>{};
  final _persisted = <(String, String, String)>{};
  int depth = 0, pageSize = 0;
  bool restart = false;
  Iterable<Json> get rows => _rows.values;
  String get next => info['hasMore'] == true ? string(info['next']) : '';
  bool validFor(Json status) => _scope(status, host, info, spaces) == scope;

  _HostBatch copy() => _HostBatch(host, spaces, scope)
    ..info = info
    ..depth = depth
    ..pageSize = pageSize
    .._tokens.addAll(_tokens)
    .._rows.addAll(_rows)
    .._persisted.addAll(_persisted);

  void forget(SessionTarget target) {
    _rows.removeWhere(
      (_, row) =>
          target.sameSpace(row) &&
          row['boundKey'] == target.key &&
          row['sessionId'] == target.sessionId,
    );
  }

  static _HostBatch read(
    String host,
    Json data,
    Json status, {
    _HostBatch? append,
    bool root = false,
  }) {
    final info = _hostInfo(data, host);
    if (info['state'] != 'ready') {
      throw ClientFailure(string(info['code'], 'host_unavailable'));
    }
    if (data['sessions'] is! List || data['workspaces'] is! List) {
      throw const ClientFailure('invalid_response');
    }
    bool belongs(Json row) => row['host'] == host;
    final spaces = objects(data['workspaces']);
    final sessions = objects(data['sessions']);
    if (!root && (!spaces.every(belongs) || !sessions.every(belongs))) {
      throw const ClientFailure('scope_changed');
    }
    final grants = root ? spaces.where(belongs).toList() : spaces;
    final scope = _scope(status, host, info, grants);
    if (scope == null || append != null && scope != append.scope) {
      throw const ClientFailure('scope_changed');
    }
    final batch = append ?? _HostBatch(host, grants, scope);
    final before = batch.depth;
    final targets = {
      for (final row in grants) row['workspaceId']: SessionTarget(row),
    };
    for (final row in sessions.where(belongs)) {
      final target = SessionTarget(row);
      if (!target.valid ||
          targets[target.workspaceId]?.sameSpace(row) != true) {
        throw const ClientFailure('scope_changed');
      }
      final binding = (target.workspaceId, target.key, target.sessionId);
      if (target.handle.isEmpty || row['ephemeral'] == true) {
        if (target.key.isEmpty || target.sessionId.isEmpty) {
          throw const ClientFailure('invalid_response');
        }
        if (!batch._persisted.contains(binding)) batch._rows[binding] = row;
        continue;
      }
      if (target.key.isNotEmpty && target.sessionId.isNotEmpty) {
        batch._persisted.add(binding);
        batch._rows.remove(binding);
      }
      final native = (target.workspaceId, target.handle, '');
      batch._rows.putIfAbsent(native, () {
        batch.depth++;
        return row;
      });
    }
    batch.info = info;
    batch.pageSize = math.min(
      _pageSize,
      math.max(batch.pageSize, batch.depth - before),
    );
    if (info['hasMore'] == true &&
        (batch.next.isEmpty ||
            !batch._tokens.add(batch.next) ||
            batch.depth == before)) {
      throw const ClientFailure('stale_cursor');
    }
    return batch;
  }

  // A newly inserted row may have moved a navigation target just beyond the
  // previous boundary. Look one slice further only when a known row is absent.
  bool missingFrom(_HostBatch fresh) =>
      _rows.keys.any((key) => key.$3.isEmpty && !fresh._rows.containsKey(key));
}

Json _replaceHosts(
  Json base,
  Map<String, _HostBatch> batches, {
  Set<String> removed = const {},
}) {
  final hosts = object(base['hosts']);
  bool keep(Json row) =>
      hosts.containsKey(row['host']) &&
      !batches.containsKey(row['host']) &&
      !removed.contains(row['host']);
  return {
    ...base,
    'hosts': {
      for (final entry in hosts.entries)
        if (!removed.contains(entry.key)) entry.key: entry.value,
      for (final entry in batches.entries) entry.key: entry.value.info,
    },
    'workspaces': [
      ...objects(base['workspaces']).where(keep),
      for (final batch in batches.values) ...batch.spaces,
    ],
    'sessions': [
      ...objects(base['sessions']).where(keep),
      for (final batch in batches.values) ...batch.rows,
    ],
  };
}

extension _DirectoryPaging on DirectoryController {
  void _resetPages() {
    _revision++;
    pages.clear();
    _loaded.clear();
  }

  void _dropHosts(Set<String> hosts) {
    for (final host in hosts) {
      _loaded.remove(host);
      pages.remove(host);
    }
    catalog = _replaceHosts(catalog, const {}, removed: hosts);
  }

  bool _prune(Json fresh) {
    final lost = {
      for (final entry in _loaded.entries)
        if (!entry.value.validFor(fresh)) entry.key,
    };
    if (lost.isEmpty) return false;
    _dropHosts(lost);
    return true;
  }

  /// R3 accepts up to 256 rows. Some providers return fewer, so only advance
  /// using their cursor and the actual number of distinct persistent rows.
  Future<Json> _readPage(int wanted, {String host = '', String page = ''}) {
    if (wanted == _pageSize || page.isEmpty && wanted < _pageSize) {
      return api.catalog(host: host, page: page);
    }
    return api.call(
      ClientRequest(
        Endpoint.catalog,
        query: {
          'limit': math.min(wanted, 256).toString(),
          if (host.isNotEmpty) 'host': host,
          if (page.isNotEmpty) 'page': page,
        },
      ),
    );
  }

  Future<_HostBatch> _readHost(
    String host,
    bool Function() current, {
    Json? first,
  }) async {
    final previous = _loaded[host];
    final loading = pages[host] == 'loading';
    final wanted = (previous?.depth ?? 0) + (loading ? previous!.pageSize : 0);
    var restart = first == null && previous!.restart;

    Future<_HostBatch> read(int limit, [_HostBatch? batch]) async {
      final data = await _readPage(limit, host: host, page: batch?.next ?? '');
      if (!current()) throw const ClientFailure('changed');
      return _HostBatch.read(host, data, status, append: batch);
    }

    while (true) {
      try {
        if (!restart && first == null) {
          return await read(_pageSize, previous!.copy());
        }
        final batch = restart
            ? await read(wanted)
            : _HostBatch.read(host, first!, status, root: true);
        if (previous == null) return batch;
        if (previous.scope != batch.scope) {
          if (restart) throw const ClientFailure('scope_changed');
          return batch;
        }
        // Do not let arbitrarily short slices or changing tokens trigger an
        // unbounded walk. Allow the previous chain plus a page in flight.
        var budget =
            math.max(
              previous._tokens.length,
              (previous.depth / _pageSize).ceil(),
            ) +
            1;
        while (batch.next.isNotEmpty && batch.depth < wanted) {
          if (budget-- == 0) throw const ClientFailure('invalid_response');
          await read(wanted - batch.depth, batch);
        }
        if (batch.next.isNotEmpty && previous.missingFrom(batch)) {
          await read(_pageSize, batch);
        }
        return batch;
      } on ClientFailure catch (error) {
        if (!current() || restart || !_expired(error.code)) rethrow;
        if (previous != null) previous.restart = true;
        restart = true;
      }
    }
  }

  Future<void> _reloadCatalog(bool Function() current) async {
    // Enlarge the shared first read only for a single known host. A deep
    // local list must not increase the requested size for every paired agent.
    final agents = object(status['agents'] ?? status['hosts']);
    final only = agents.length == 1 ? _loaded[agents.keys.single] : null;
    final limit = only?.depth ?? _pageSize;
    Json first;
    try {
      first = await _readPage(limit);
    } on ClientFailure catch (error) {
      if (!current()) return;
      if (!_expired(error.code)) rethrow;
      first = await _readPage(limit);
    }
    if (!current()) return;
    if (first['sessions'] is! List ||
        first['workspaces'] is! List ||
        first['hosts'] is! Json) {
      throw const ClientFailure('invalid_response');
    }
    final batches = <String, _HostBatch>{};
    final removed = <String>{};
    final errors = <String, String>{};
    for (final host in object(first['hosts']).keys) {
      final info = _hostInfo(first, host);
      if (info['state'] == 'offline') continue;
      final prior = _loaded[host];
      try {
        batches[host] = await _readHost(host, current, first: first);
      } on ClientFailure catch (error) {
        if (!current()) return;
        if (_lostScope(error) ||
            info['hostRef'] != null &&
                info['hostRef'] != prior?.info['hostRef']) {
          removed.add(host);
        } else if (prior != null &&
            prior.validFor(status) &&
            (info['state'] == 'error' ||
                _scope(
                      status,
                      host,
                      info,
                      objects(
                        first['workspaces'],
                      ).where((row) => row['host'] == host).toList(),
                    ) ==
                    prior.scope)) {
          // A partial refresh cannot replace a verified host. Its old cursor
          // is no longer safe to append to, even after an ordinary timeout.
          prior.restart = true;
          batches[host] = prior;
          errors[host] = 'error';
        } else if (info['state'] == 'ready') {
          removed.add(host);
        }
      }
      if (!current()) return;
    }
    _loaded
      ..clear()
      ..addAll(batches);
    pages
      ..clear()
      ..addAll(errors);
    catalog = _replaceHosts(first, batches, removed: removed);
  }
}
