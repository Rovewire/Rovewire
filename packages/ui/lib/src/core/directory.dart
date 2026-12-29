import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'package:flutter/foundation.dart';
import 'channel.dart';
import 'json.dart';
import 'identity.dart';

part 'paging.dart';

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
  Completer<void>? _refreshDone;
  Timer? _handshake, _retry;
  bool _disposed = false, _refreshing = false, _refreshAgain = false;
  int _link = 0, _revision = 0, _failures = 0, _connectionRevision = 0;
  ConnectionPhase phase = ConnectionPhase.opening;
  Json status = const {}, catalog = const {};
  final pages = <String, String>{};
  final _loaded = <String, _HostBatch>{};
  String? problem;
  VoidCallback? onInvalidated, onReconciled;
  bool Function(Json next)? retainsAccess;
  ValueChanged<String>? onChanged;
  bool get online => !_disposed && phase == ConnectionPhase.ready;
  bool get refreshing => _refreshing;
  bool restoringAgent([String? host]) =>
      objects(object(status['connections'])['installations']).any(
        (row) =>
            (host == null || row['agent'] == host) &&
            row['selected'] == true &&
            row['enabled'] == true &&
            row['restoring'] == true,
      );
  String get instance => string(status['instance']);
  List<Json> get sessions => objects(catalog['sessions']);
  List<Json> get workspaces => objects(catalog['workspaces']);
  bool get gatewayReady => object(status['gateway'])['state'] == null
      ? status['ready'] == true
      : object(status['gateway'])['state'] == 'ready';

  bool _alive(int link) => !_disposed && _link == link;
  void _finishRefresh() {
    _refreshing = false;
    _refreshAgain = false;
    final done = _refreshDone;
    _refreshDone = null;
    done?.complete();
  }

  void _invalidate({bool firstHello = false}) {
    api.invalidate();
    _resetPages();
    if (!firstHello) _finishRefresh();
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
        if (!ClientEvent.acceptsHello(event.data)) {
          return _disconnect(link, const ClientFailure('incompatible'));
        }
        _handshake?.cancel();
        _invalidate(firstHello: phase == ConnectionPhase.opening);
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
        final connections = event.type == 'connections.changed';
        if (connections) _connectionRevision++;
        final update = connections
            ? <String, dynamic>{...status, 'connections': event.data}
            : event.data;
        if (update['instance'] != null &&
            (update['instance'] != instance ||
                retainsAccess?.call(update) == false)) {
          phase = ConnectionPhase.checking;
          status = update;
          catalog = const {};
          _invalidate();
          notifyListeners();
        } else if (update['instance'] != null &&
            (_prune(update) || connections)) {
          // Show start/cancel/settle immediately, even if a catalog refresh
          // for another agent is still pending.
          status = update;
          notifyListeners();
        }
        unawaited(refresh());
      case 'catalog.changed':
        if (phase != ConnectionPhase.opening) unawaited(refresh());
      case 'changed':
        if (online) onChanged?.call(string(event.data['binding_id']));
    }
  }

  /// Only an explicit retry may ask the local host to start another gateway.
  /// Status polling must never send a command.
  Future<void> retry() async {
    if (_disposed) return;
    if (phase == ConnectionPhase.checking &&
        object(status['gateway'])['retryable'] == true) {
      if (problem == null) return;
      final link = _link;
      problem = null;
      notifyListeners();
      try {
        await api.call(
          ClientRequest(
            Endpoint.connections,
            body: {'action': 'retry-gateway', 'instance': instance},
          ),
        );
      } on ClientFailure {
        // A concurrent recovery can already have replaced this instance.
      }
      if (!_alive(link)) return;
    }
    await refresh();
  }

  /// A request made during a read waits for the trailing status and catalog,
  /// including publication to listeners. On failure or disconnection the
  /// wait ends as well. Callers must recheck online state and their grant.
  Future<void> refresh() {
    if (_disposed) return Future.value();
    if (_link == 0 ||
        phase == ConnectionPhase.offline ||
        phase == ConnectionPhase.incompatible ||
        phase == ConnectionPhase.stopped) {
      unawaited(connect());
      if (phase != ConnectionPhase.opening) return Future.value();
    }
    final done = _refreshDone ??= Completer<void>();
    if (phase == ConnectionPhase.opening) return done.future;
    if (_refreshing) {
      _refreshAgain = true;
    } else {
      _refreshing = true;
      unawaited(_runRefresh(done));
    }
    return done.future;
  }

  Future<void> _runRefresh(Completer<void> done) async {
    // A refresh owns all pending page intents. Fence their replies before
    // checking status and replay the requested depth with fresh cursors.
    _revision++;
    final link = _link, epoch = api.epoch;
    bool current() => _alive(link) && epoch == api.epoch;
    bool latest() => current() && !_refreshAgain;
    var reconciled = false;
    try {
      do {
        _refreshAgain = false;
        final revision = _connectionRevision;
        final fresh = await api.status();
        if (!current()) return;
        if (instance.isNotEmpty &&
            (fresh['instance'] != instance ||
                retainsAccess?.call(fresh) == false)) {
          phase = ConnectionPhase.checking;
          catalog = const {};
          _resetPages();
          onInvalidated?.call();
        }
        // An older status read must not resurrect a cancelled installation.
        if (revision != _connectionRevision &&
            fresh['instance'] == instance &&
            status.containsKey('connections')) {
          status = {...fresh, 'connections': status['connections']};
        } else {
          status = fresh;
        }
        _prune(status);
        if (!gatewayReady) {
          phase = ConnectionPhase.checking;
          _resetPages();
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
        if (!latest()) continue;
        await _reloadCatalog(latest);
        if (!current()) return;
        if (_refreshAgain) continue;
        _retry?.cancel();
        _failures = 0;
        problem = null;
        phase = ConnectionPhase.ready;
        reconciled = true;
      } while (_refreshAgain && current());
    } catch (e) {
      if (current()) _disconnect(link, e);
    } finally {
      if (_refreshDone == done) {
        _finishRefresh();
        notifyListeners();
        if (reconciled && current() && !refreshing) onReconciled?.call();
      }
    }
  }

  Json? rowFor(SessionTarget target) => sessions
      .where(
        (v) => target.matches(v) || target.matchesTemporaryRow(v, instance),
      )
      .firstOrNull;

  void forgetBinding(SessionTarget target) {
    if (!online || target.key.isEmpty) return;
    _loaded[target.host]?.forget(target);
    catalog = {
      ...catalog,
      'sessions': [
        for (final row in sessions)
          if (!(target.sameSpace(row) &&
              row['boundKey'] == target.key &&
              row['sessionId'] == target.sessionId))
            row,
      ],
    };
    notifyListeners();
    unawaited(refresh());
  }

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
    if (!online || refreshing || pages[host] == 'loading' || page.isEmpty)
      return;
    final previous = _loaded[host];
    if (previous == null || previous.next != page) return;
    if (!previous.validFor(status)) {
      _dropHosts({host});
      notifyListeners();
      return refresh();
    }
    final serial = _revision;
    bool current() =>
        !_disposed && serial == _revision && _loaded[host] == previous;
    pages[host] = 'loading';
    notifyListeners();
    try {
      if (!current()) return;
      final batch = await _readHost(host, current);
      if (!current()) return;
      if (!batch.validFor(status)) throw const ClientFailure('scope_changed');
      _loaded[host] = batch;
      catalog = _replaceHosts(catalog, {host: batch});
      pages.remove(host);
      notifyListeners();
    } on ClientFailure catch (error) {
      if (!current()) return;
      if (_lostScope(error)) {
        _dropHosts({host});
        notifyListeners();
        return refresh();
      }
      pages[host] = 'error';
      notifyListeners();
    }
  }

  void disposeConnection() {
    if (_disposed) return;
    _disposed = true;
    _link++;
    _finishRefresh();
    _resetPages();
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
