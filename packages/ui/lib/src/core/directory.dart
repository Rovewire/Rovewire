import 'dart:async';
import 'dart:math' as math;
import 'package:flutter/foundation.dart';
import 'channel.dart';
import 'json.dart';
import 'identity.dart';

enum ConnectionPhase {
  opening,
  checking,
  loading,
  ready,
  offline,
  incompatible,
  stopped,
}

/// Refreshes the catalog independently of the active transcript. No session
/// changes or writes can cross the lifetime of a transport handshake.
class DirectoryController extends ChangeNotifier {
  DirectoryController(this.api);
  final ClientApi api;
  StreamSubscription<ClientEvent>? _subscription;
  Timer? _handshake, _retry;
  bool _disposed = false, _refreshing = false, _refreshAgain = false;
  int _link = 0, _revision = 0, _failures = 0;
  ConnectionPhase phase = ConnectionPhase.opening;
  Json status = const {}, catalog = const {};
  final pages = <String, String>{};
  String? problem;
  VoidCallback? onInvalidated, onReconciled;
  bool Function(Json next)? retainsAccess;
  ValueChanged<String>? onChanged;
  bool get online => phase == ConnectionPhase.ready;
  bool get refreshing => _refreshing;
  String get instance => string(status['instance']);
  List<Json> get sessions => objects(catalog['sessions']);
  List<Json> get workspaces => objects(catalog['workspaces']);
  bool get gatewayReady => object(status['gateway'])['state'] == null
      ? status['ready'] == true
      : object(status['gateway'])['state'] == 'ready';

  bool _alive(int link) => !_disposed && _link == link;
  void _invalidate() {
    api.invalidate();
    _revision++;
    pages.clear();
    _refreshing = false;
    _refreshAgain = false;
    onInvalidated?.call();
  }

  Future<void> connect() async {
    if (_disposed) return;
    final link = ++_link;
    _retry?.cancel();
    _handshake?.cancel();
    _invalidate();
    phase = ConnectionPhase.opening;
    problem = null;
    notifyListeners();
    final previous = _subscription;
    _subscription = null;
    // The link revision already fences messages from the old connection.
    // A stuck platform close must not defer the next handshake indefinitely.
    unawaited(previous?.cancel().catchError((Object _) {}));
    if (!_alive(link)) return;
    _handshake = Timer(const Duration(seconds: 12), () {
      if (_alive(link) && phase == ConnectionPhase.opening)
        _disconnect(link, const ClientFailure('timeout'));
    });
    try {
      _subscription = api.channel.connect().listen(
        (event) {
          if (_alive(link)) _event(link, event);
        },
        onError: (Object error) => _disconnect(link, error),
        onDone: () => _disconnect(link, const ClientFailure('not_connected')),
        cancelOnError: true,
      );
    } catch (e) {
      _disconnect(link, e);
    }
  }

  void _disconnect(int link, Object error, {bool stopped = false}) {
    if (!_alive(link)) return;
    _link++;
    _invalidate();
    _handshake?.cancel();
    unawaited(_subscription?.cancel());
    _subscription = null;
    final failure = error is ClientFailure
        ? error
        : const ClientFailure('not_connected');
    final invalid = failure.code == 'incompatible';
    phase = stopped
        ? ConnectionPhase.stopped
        : invalid
        ? ConnectionPhase.incompatible
        : ConnectionPhase.offline;
    problem = stopped ? '服务已停止。' : failure.message;
    if (invalid || failure.revoked || stopped) {
      status = const {};
      catalog = const {};
    }
    notifyListeners();
    if (invalid || stopped) return;
    // An event stream failure starts a bounded retry interval. A successful
    // handshake resets it. No application command participates in a retry.
    final seconds = math.min(30, 1 << math.min(_failures++, 5));
    _retry = Timer(Duration(seconds: seconds), connect);
  }

  void _event(int link, ClientEvent event) {
    switch (event.type) {
      case 'hello':
        if (event.data['revision'] != 3 || string(event.data['id']).isEmpty) {
          return _disconnect(link, const ClientFailure('incompatible'));
        }
        _handshake?.cancel();
        _invalidate();
        phase = ConnectionPhase.checking;
        notifyListeners();
        unawaited(refresh());
      case 'service.stopping':
        _disconnect(link, const ClientFailure('not_connected'), stopped: true);
      case 'status.changed':
      case 'connections.changed':
        if (phase == ConnectionPhase.opening) return;
        // A changed grant immediately fences writes, including during a slow
        // catalog request. The refresh below reads the authoritative status.
        if (event.type == 'status.changed' &&
            event.data['instance'] != null &&
            (event.data['instance'] != instance ||
                retainsAccess?.call(event.data) == false)) {
          phase = ConnectionPhase.checking;
          status = event.data;
          catalog = const {};
          _invalidate();
          notifyListeners();
        }
        unawaited(refresh());
      case 'catalog.changed':
        if (phase != ConnectionPhase.opening) unawaited(refresh());
      case 'changed':
        if (online) onChanged?.call(string(event.data['binding_id']));
    }
  }

  Future<void> refresh() async {
    if (_disposed) return;
    if (phase == ConnectionPhase.offline ||
        phase == ConnectionPhase.incompatible ||
        phase == ConnectionPhase.stopped) {
      return connect();
    }
    if (phase == ConnectionPhase.opening) return;
    if (_refreshing) {
      _refreshAgain = true;
      return;
    }
    _refreshing = true;
    final link = _link, epoch = api.epoch;
    bool current() => _alive(link) && epoch == api.epoch;
    try {
      do {
        _refreshAgain = false;
        final fresh = await api.status();
        if (!current()) return;
        if (instance.isNotEmpty &&
            (fresh['instance'] != instance ||
                retainsAccess?.call(fresh) == false)) {
          phase = ConnectionPhase.checking;
          catalog = const {};
          onInvalidated?.call();
        }
        status = fresh;
        if (!gatewayReady) {
          phase = ConnectionPhase.checking;
          problem = object(status['gateway'])['state'] == 'error'
              ? '网关暂不可用，请查看连接诊断。'
              : null;
          onInvalidated?.call();
          notifyListeners();
          if (!_refreshAgain) {
            _retry?.cancel();
            _retry = Timer(
              Duration(seconds: math.min(15, 1 << math.min(_failures++, 4))),
              refresh,
            );
          }
          continue;
        }
        if (!online) phase = ConnectionPhase.loading;
        notifyListeners();
        final next = await api.catalog();
        if (!current()) return;
        if (_refreshAgain) continue;
        if (next['sessions'] is! List ||
            next['workspaces'] is! List ||
            next['hosts'] is! Map) {
          throw const ClientFailure('invalid_response');
        }
        _revision++;
        pages.clear();
        catalog = next;
        _retry?.cancel();
        _failures = 0;
        problem = null;
        phase = ConnectionPhase.ready;
        notifyListeners();
        onReconciled?.call();
      } while (_refreshAgain && current());
    } catch (e) {
      if (current()) _disconnect(link, e);
    } finally {
      if (current()) {
        _refreshing = false;
        notifyListeners();
      }
    }
  }

  Json? rowFor(SessionTarget target) =>
      sessions.where(target.matches).firstOrNull;
  Json? spaceFor(SessionTarget target) =>
      workspaces.where(target.sameSpace).firstOrNull;

  bool allowed(SessionTarget target, {bool write = false}) {
    if (!online || !target.valid || !target.trustedBy(status)) return false;
    final host = object(object(catalog['hosts'])[target.host]);
    if (host['state'] != 'ready' || host['hostRef'] != target.hostRef)
      return false;
    final space = spaceFor(target);
    return space?['canRead'] == true &&
        (!write ||
            !target.readOnly &&
                space?['canContinue'] == true &&
                rowFor(target)?['mode'] != 'read');
  }

  Future<void> more(String host, String page) async {
    if (!online || pages[host] == 'loading' || page.isEmpty) return;
    final previous = object(object(catalog['hosts'])[host]);
    if (previous['hasMore'] != true || previous['next'] != page) return;
    final serial = _revision;
    pages[host] = 'loading';
    notifyListeners();
    try {
      final data = await api.catalog(host: host, page: page);
      if (_disposed || serial != _revision) return;
      final next = object(object(data['hosts'])[host]);
      if (next['state'] != 'ready' ||
          next['hostRef'] != previous['hostRef'] ||
          next['hasMore'] == true &&
              (next['next'] == page || string(next['next']).isEmpty)) {
        throw const ClientFailure('stale_cursor');
      }
      List<Json> merge(String field, String Function(SessionTarget) key) {
        final result = <String, Json>{};
        for (final row in objects(catalog[field])) {
          result[key(SessionTarget(row))] = row;
        }
        for (final row in objects(data[field])) {
          if (row['host'] != host || row['hostRef'] != previous['hostRef'])
            continue;
          result.putIfAbsent(key(SessionTarget(row)), () => row);
        }
        return result.values.toList();
      }

      String group(SessionTarget v) =>
          identity([v.host, v.hostRef, v.workspaceId, v.deviceId, v.shareId]);
      catalog = {
        ...catalog,
        'hosts': {...object(catalog['hosts']), host: next},
        'sessions': merge(
          'sessions',
          (v) => identity([group(v), v.handle.isEmpty ? v.key : v.handle]),
        ),
        'workspaces': merge('workspaces', group),
      };
      pages.remove(host);
    } catch (_) {
      if (serial == _revision) pages[host] = 'error';
    } finally {
      if (!_disposed && serial == _revision) notifyListeners();
    }
  }

  void disposeConnection() {
    _disposed = true;
    _link++;
    _handshake?.cancel();
    _retry?.cancel();
    api.invalidate();
    unawaited(_subscription?.cancel());
    unawaited(api.channel.close());
  }

  @override
  void dispose() {
    disposeConnection();
    super.dispose();
  }
}
