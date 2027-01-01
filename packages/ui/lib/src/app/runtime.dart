import 'dart:async';
import 'package:flutter/foundation.dart';
import '../core/background.dart';
import '../core/channel.dart';
import '../core/directory.dart';
import '../core/drafts.dart';
import '../core/identity.dart';
import '../core/json.dart';
import '../core/pending.dart';
import '../core/platform.dart';
import '../core/session.dart';
import '../core/storage.dart';
import '../catalog/catalog.dart';
import '../files/transfers.dart';
import '../settings/settings_data.dart' show AgentManagementFactory;

/// One instance per application window. A view may be removed at the narrow
/// breakpoint without disconnecting the agent or disposing its editor.
class WorkbenchRuntime {
  WorkbenchRuntime({
    required WorkbenchChannel channel,
    required ClientStorage storage,
    required this.localAgents,
    this.platform = const ClientPlatform(),
  }) : records = LocalRecords(storage),
       directory = DirectoryController(
         ClientApi(localAgents == null ? ControllerChannel(channel) : channel),
       ) {
    preferences = ClientPreferences(records);
    sessions = SessionController(
      directory,
      EditorRecords(records),
      WriteJournal(records),
    );
    files = Transfers(sessions, platform);
    tasks = BackgroundTasks(sessions);
    catalog = ValueNotifier(_project());
    for (final source in _sources) {
      source.addListener(_update);
    }
    sessions.addListener(_changed);
  }
  final ClientPlatform platform;
  final AgentManagementFactory? localAgents;
  final LocalRecords records;
  final DirectoryController directory;
  late final ClientPreferences preferences;
  // Hosts restore local appearance before showing their first frame. Connecting
  // to the service remains independent of that first paint.
  late final Future<void> preferencesReady = preferences.load();
  late final SessionController sessions;
  late final Transfers files;
  late final BackgroundTasks tasks;
  late final ValueNotifier<CatalogData> catalog;
  Iterable<Listenable> get _sources => [
    directory,
    preferences,
    sessions.editors.hasChanges,
  ];
  bool _started = false, _closed = false;
  Object? _signature;
  void _changed() {
    final s = sessions.current;
    final next = (
      sessions.selection,
      sessions.selecting,
      sessions.pending,
      s?.key,
      s?.title,
      s?.running,
      terminalOutcome(s?.value),
      object(s?.value['summary'])['count'],
      s?.value['occupancy'],
      s?.value['queueRevision'],
    );
    if (_signature != next) {
      _signature = next;
      // A click is not a committed selection. Keep the old row selected
      // until the new binding is verified. Directory changes still rebuild
      // the catalog immediately, including loss of a share or installation.
      if (sessions.selecting && catalog.value.activeRow != null) return;
      _update();
    }
  }

  void _update() {
    if (!_closed) {
      final networks = objects(object(directory.status['lan'])['networks']);
      if (networks.isNotEmpty) {
        final current = networks.first;
        preferences.activate(
          string(current['id']),
          origins: strings(current['origins']),
        );
      }
      catalog.value = _project();
    }
  }

  CatalogData _project() {
    final d = directory, s = sessions;
    final drafts = <String>{}, unfinished = <String>{};
    for (final row in d.sessions) {
      final target = SessionTarget(row);
      if (target.key.isEmpty || !d.allowed(target)) continue;
      final key = s.localKeyFor(row);
      if (s.editors.hasText(key)) drafts.add(target.key);
      if (s.journal[key] != null) unfinished.add(target.key);
    }
    final active = s.current;
    return CatalogData.fromJson(
      d.status,
      d.catalog,
      activeKey: s.selected.value,
      disconnectedRun: s.disconnectedRun,
      snapshots: {if (active != null && s.online) active.key: active.value},
      draftKeys: drafts,
      unfinishedKeys: unfinished,
      connected: d.online,
      loading:
          d.phase == ConnectionPhase.loading ||
          d.phase == ConnectionPhase.checking ||
          d.phase == ConnectionPhase.opening,
      error: d.problem != null,
      refreshing: d.refreshing,
      busy: s.selecting,
      controllerOnly: localAgents == null,
      themeMode: preferences.mode,
      pageStates: d.pages,
    );
  }

  Future<void> start() async {
    if (_started || _closed) return;
    _started = true;
    await preferencesReady;
    if (!_closed) await directory.connect();
  }

  Future<void> flush() async {
    await sessions.editors.flush();
    await records.flush();
  }

  int? _pairingFlow;

  /// Cancel only the invitation that was active when the window was hidden.
  /// The service also fences a cancel that overtakes its own start.
  Future<void> cancelPendingPairing() async {
    final flow = _pairingFlow;
    if (flow == null || _closed) return;
    await settingsAction('pairing', {'action': 'cancel', 'flow': flow});
  }

  Future<Json> settingsAction(String op, Json payload) async {
    if (_closed) throw const ClientFailure('changed');
    if (op == 'preferences') {
      const keys = {
        'mode',
        'appearance',
        'zoom',
        'closeBehavior',
        'agentCompletionNotification',
        'savedTheme',
        'grouping',
      };
      if (payload.keys.any((k) => !keys.contains(k)))
        throw const ClientFailure('invalid_request');
      await preferences.update(payload);
      return const {};
    }
    final endpoint = switch (op) {
      'connections' => Endpoint.connections,
      'pairing' => Endpoint.pairing,
      'workspaces' => Endpoint.workspaces,
      _ => throw const ClientFailure('unsupported_capability'),
    };
    final request = ClientRequest(endpoint, body: payload);
    if (localAgents == null && !ControllerChannel.allows(request)) {
      throw const ClientFailure('unsupported_capability');
    }
    if (!directory.online) throw const ClientFailure('not_connected');
    final pairing = endpoint == Endpoint.pairing;
    final action = payload['action'];
    final flow = pairing ? payload['flow'] : null;
    if (flow is int && (action == 'invite' || action == 'discover')) {
      _pairingFlow = flow;
    }
    // Inspection runs every second. Re-reading every loaded catalog page
    // here races the status stream and postpones unrelated page requests.
    final refresh = pairing
        ? const {
            'accept',
            'grants',
            'permissions',
            'switch',
            'merge',
            'registerWorkspace',
            'clear',
            'danger',
            'retry',
            'disconnect',
            'unpair',
          }.contains(action)
        : !const {'status', 'list', 'discover', 'nearby'}.contains(action);
    try {
      final reply = await directory.api.call(request);
      if (_closed) throw const ClientFailure('changed');
      if (flow != null &&
          flow == _pairingFlow &&
          (action == 'cancel' ||
              action == 'accept' ||
              reply['peer'] != null && reply['networks'] == null)) {
        _pairingFlow = null;
      }
      return reply;
    } finally {
      // Failed or cancelled operations can still update the host directory.
      if (!_closed && refresh && directory.online)
        unawaited(directory.refresh());
    }
  }

  void dispose() {
    if (_closed) return;
    _closed = true;
    for (final source in _sources) {
      source.removeListener(_update);
    }
    sessions.removeListener(_changed);
    files.dispose();
    tasks.dispose();
    catalog.dispose();
    sessions.dispose();
    sessions.editors.dispose();
    directory.dispose();
    preferences.dispose();
    records.dispose();
  }
}
