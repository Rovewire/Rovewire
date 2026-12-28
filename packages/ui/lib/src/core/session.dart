import 'dart:async';
import 'package:flutter/foundation.dart';
import 'channel.dart';
import 'directory.dart';
import 'drafts.dart';
import 'history.dart';
import 'identity.dart';
import 'json.dart';
import 'open_request.dart';
import 'pending.dart';
import 'refresh.dart';
import 'storage.dart';

part 'session_actions.dart';

/// One visible conversation with a replaceable stream subscription.
/// Read completions capture the selection revision, not just the host name.
class SessionController extends ChangeNotifier {
  SessionController(this.directory, this.editors, this.journal) {
    directory.retainsAccess = (fresh) {
      // During a hand-off the previous header and history can still be on
      // screen. Revoking either grant must clear the surface immediately.
      final departing = _departing;
      if (departing != null &&
          (!departing.trustedBy(fresh) ||
              departing.localKey(fresh) !=
                  departing.localKey(directory.status)))
        return false;
      final target = current?.target ?? _opening;
      return target == null ||
          target.trustedBy(fresh) &&
              target.localKey(fresh) ==
                  (scope ?? target.localKey(directory.status));
    };
    directory.onInvalidated = _invalidate;
    directory.onReconciled = () => unawaited(_reconcile());
    directory.onChanged = (key) {
      if (key.isNotEmpty && key == current?.key) refresh.request();
    };
    subscriptions = SubscriptionQueue((key, visible) async {
      await api.call(
        ClientRequest(
          Endpoint.subscribe,
          body: {'binding_id': key, 'visible': visible},
        ),
      );
    });
    refresh = SnapshotRefresh(sync);
  }
  final DirectoryController directory;
  final EditorRecords editors;
  final WriteJournal journal;
  final historyProgress = ValueNotifier<String?>(null);
  late final _openRequests = OpenRequests(
    directory,
    onProgress: (value) => historyProgress.value = value,
  );
  late final SubscriptionQueue subscriptions;
  late final SnapshotRefresh refresh;
  ClientApi get api => directory.api;
  LocalRecords get records => editors.records;
  SessionSnapshot? current;
  SessionTarget? _opening, _departing;
  SessionTarget? activeTarget;
  final _recent = <String, SessionTarget>{};
  String localKeyFor(Json row) {
    final target = SessionTarget(row);
    final known = _recent[target.key];
    return (known != null && known.matchesTemporaryRow(row, directory.instance)
            ? known
            : target)
        .localKey(directory.status);
  }

  EditorRecord? editor;
  bool selecting = false,
      loadingOlder = false,
      _closed = false,
      _restored = false;
  String? message;
  Json? _restore;
  // The selected snapshot is discarded immediately on disconnect. Keep only
  // the binding that was executing, until the next verified selection.
  String? get disconnectedRun =>
      _restore?['wasRunning'] == true ? string(_restore?['boundKey']) : null;
  int _selection = 0, recoveryRevision = 0;
  final _busy = <String, String>{};
  final _checking = <String>{};
  final selected = ValueNotifier<String?>(null);
  final attachments = <Json>[];
  String? get scope => editor?.scope;
  bool get pending => scope != null && journal[scope!] != null;
  bool get busy => _busy.containsKey(scope) || pending;
  bool get cancelling => _busy[scope] == 'cancel';
  bool get online =>
      current != null &&
      !selecting &&
      subscriptions.owns(current!.key) &&
      directory.allowed(current!.target);
  bool get writable =>
      online &&
      current!.writable &&
      directory.allowed(current!.target, write: true);
  int get selection => _selection;
  bool _valid(int revision) => !_closed && revision == _selection;
  // The timeline and service observers still receive every update.
  final _controls = ValueNotifier<int>(0);
  Listenable get controlChanges => _controls;

  void _notify({bool transcriptOnly = false}) {
    if (_closed) return;
    if (!transcriptOnly) _controls.value++;
    notifyListeners();
  }

  void clearMessage() {
    message = null;
    _notify();
  }

  bool prepareFirstTurn(String text, int version) {
    final draft = editor;
    if (!_valid(version) ||
        !writable ||
        busy ||
        draft == null ||
        draft.text.isNotEmpty ||
        text.trim().isEmpty)
      return false;
    editors.edit(draft, text, text.length);
    _notify();
    return true;
  }

  void _invalidate() {
    final old = current;
    if (old != null)
      _restore = {
        ...(activeTarget ?? old.target).pointer,
        if (old.running) 'wasRunning': true,
        if (scope != null) 'scope': recordKey('scope', scope!),
      };
    _reset();
    _recent.clear();
    subscriptions.reset();
    _notify();
  }

  void _reset() {
    _selection++;
    activeTarget = _opening = _departing = null;
    selecting = loadingOlder = false;
    historyProgress.value = null;
    selected.value = null;
    current = null;
    editor = null;
    attachments.clear();
    refresh.reset();
    unawaited(editors.flush().catchError((Object _) {}));
  }

  void leave() {
    if (_closed) return;
    unawaited(subscriptions.show(null).catchError((Object _) {}));
    _restore = null;
    _restored = true;
    message = null;
    _reset();
    unawaited(records.save('active-v1', null).catchError((Object _) {}));
    _notify();
  }

  Future<void> _reconcile() async {
    final revision = _selection;
    if (current != null) {
      final target = current!.target;
      if (!directory.allowed(target) ||
          target.localKey(directory.status) != scope) {
        leave();
        message = '会话权限或安装已变化，请重新选择。';
        _notify();
      } else {
        final row = directory.rowFor(target);
        if (row != null &&
            (row['mode'] == 'read' && !target.readOnly ||
                row['boundKey'] != null && row['boundKey'] != target.key)) {
          await open(row, restore: true);
        } else {
          refresh.request();
        }
      }
      return;
    }
    if (selecting) return;
    Json? saved = _restore;
    if (saved == null && !_restored) {
      _restored = true;
      try {
        saved = await records.read('active-v1');
      } on ClientFailure {
        return;
      }
    }
    if (!_valid(revision) || saved == null || saved.isEmpty) return;
    final target = SessionTarget(saved);
    if (!directory.allowed(target)) {
      final host = object(object(directory.status['agents'])[target.host]);
      _restore =
          !target.remote &&
              host['hostRef'] == target.hostRef &&
              host['connected'] == false
          ? saved
          : null;
      message = '上次会话不可用，请从列表重新选择。';
      _notify();
      return;
    }
    var row = directory.rowFor(target);
    for (var n = 0; row == null && n < 8 && _valid(revision); n++) {
      final host = object(object(directory.catalog['hosts'])[target.host]);
      if (host['hasMore'] != true || directory.pages[target.host] != null)
        break;
      await directory.more(target.host, string(host['next']));
      row = directory.rowFor(target);
    }
    if (!_valid(revision)) return;
    _restore = null;
    if (row == null ||
        target.readOnly && row['mode'] != 'read' ||
        saved['scope'] != null &&
            saved['scope'] !=
                recordKey('scope', target.localKey(directory.status))) {
      message = '无法确认上次会话，请从列表重新选择。';
      _notify();
      return;
    }
    await open(row, restore: true, expected: target);
  }

  int _begin(SessionTarget target) {
    _selection++;
    _departing = current?.target ?? _departing;
    _opening = target;
    activeTarget = null;
    current = null;
    editor = null;
    attachments.clear();
    message = null;
    selected.value = null;
    historyProgress.value = null;
    selecting = true;
    _restore = null;
    _restored = true;
    loadingOlder = false;
    refresh.reset();
    _notify();
    return _selection;
  }

  // A previously confirmed local binding can register its stream while
  // the authoritative first read is in flight. No snapshot, editor or
  // permission is borrowed from the previous visit.
  bool _canResume(SessionTarget target) {
    final known = _recent[target.key];
    return known != null &&
        !target.remote &&
        target.handle.isNotEmpty &&
        known.bindingInstance.isNotEmpty &&
        known.bindingInstance == directory.instance &&
        known.sessionId == target.sessionId &&
        known.readOnly == target.readOnly &&
        known.matches(target.pointer);
  }

  Future<void> _watch(int version, SessionTarget target) => subscriptions.show(
    target.key,
    current: () => _valid(version) && directory.allowed(target),
  );

  Future<void> open(
    Json row, {
    bool restore = false,
    SessionTarget? expected,
  }) async {
    final target = SessionTarget(row);
    final live = directory.rowFor(target);
    if (live == null ||
        !directory.allowed(target) ||
        live['mode'] != row['mode'] ||
        live['boundKey'] != row['boundKey'] ||
        live['sessionId'] != row['sessionId']) {
      message = '会话已变化，请刷新列表后重试。';
      _notify();
      return;
    }
    if (!restore &&
        current != null &&
        target.sameBinding(current!.value) &&
        online)
      return;
    final version = _begin(target);
    try {
      final readOnly =
          target.readOnly || !directory.allowed(target, write: true);
      late final Json result;
      if (target.key.isNotEmpty && target.sessionId.isNotEmpty) {
        final read = _openRequests.snapshot(
          target.key,
          () =>
              _valid(version) && directory.online && directory.allowed(target),
        );
        if (!restore && expected == null && _canResume(target)) {
          await Future.wait<void>([
            read.then<void>((value) => result = value),
            _watch(version, target),
          ], eagerError: true);
        } else {
          result = await read;
        }
      } else {
        if (target.handle.isEmpty ||
            restore &&
                (row['running'] == true ||
                    row['occupancy'] == 'managed_active')) {
          throw const ClientFailure('changed');
        }
        final mode = readOnly ? 'read' : 'continue';
        result = await _openRequests.send(
          target: target,
          operation: 'bind',
          mode: mode,
          automatic: restore,
          current: () => _valid(version),
          admit: (requestId) => api.call(
            ClientRequest(
              Endpoint.bind,
              body: {
                'requestId': requestId,
                'host': target.host,
                'workspaceId': target.workspaceId,
                'nativeHandle': target.handle,
                'title': string(row['title']),
                'mode': mode,
              },
            ),
          ),
        );
      }
      if (!_valid(version)) return;
      final next = SessionSnapshot(object(result['session']));
      if (!target.matches(next.value) ||
          expected != null && !expected.matches(next.value) ||
          (target.key.isNotEmpty && !target.sameBinding(next.value)) ||
          (readOnly && !next.target.readOnly))
        throw const ClientFailure('changed');
      await _install(version, next);
    } catch (e) {
      _openError(version, e);
    }
  }

  Future<bool> create(
    String host,
    String workspaceId, {
    SessionSnapshot? source,
  }) async {
    if (selecting || !directory.online) return false;
    final spaces = directory.workspaces.where(
      (w) => w['host'] == host && w['workspaceId'] == workspaceId,
    );
    if (spaces.length != 1 ||
        spaces.single['canRead'] != true ||
        source == null && spaces.single['canCreate'] != true ||
        !SessionTarget(spaces.single).trustedBy(directory.status) ||
        source != null &&
            (!source.sameContent(current) ||
                source.target.readOnly ||
                !source.supports('session.fork_latest') ||
                !online))
      return false;
    final version = _begin(SessionTarget(spaces.single));
    try {
      final reply = await _openRequests.send(
        target: source?.target ?? SessionTarget(spaces.single),
        operation: source == null ? 'create' : 'fork',
        mode: 'continue',
        current: () => _valid(version),
        admit: (requestId) => source == null
            ? api.call(
                ClientRequest(
                  Endpoint.create,
                  body: {
                    'host': host,
                    'workspaceId': workspaceId,
                    'requestId': requestId,
                  },
                ),
              )
            : api.action(source.key, 'fork', {'requestId': requestId}),
      );
      if (!_valid(version)) return false;
      final next = SessionSnapshot(object(reply['session']));
      if (!next.target.sameSpace(spaces.single))
        throw const ClientFailure('changed');
      await _install(version, next);
      if (_valid(version)) unawaited(directory.refresh());
      return _valid(version) && current != null;
    } catch (e) {
      _openError(version, e);
      return false;
    }
  }

  void _openError(int revision, Object error) {
    if (!_valid(revision)) return;
    final stale = _opening;
    _opening = _departing = null;
    if (error is ClientFailure &&
        error.code == 'stale_binding' &&
        stale != null) {
      directory.forgetBinding(stale);
    }
    selecting = false;
    historyProgress.value = null;
    message = error is ClientFailure
        ? (error.unknown ? '打开结果待核对，请先刷新会话列表。' : error.message)
        : '无法打开会话，请重试。';
    unawaited(subscriptions.show(null).catchError((Object _) {}));
    _notify();
  }

  Future<void> _install(int version, SessionSnapshot next) async {
    if (!directory.allowed(next.target))
      throw const ClientFailure('grant_denied');
    final local = next.target.localKey(directory.status);
    late final EditorRecord record;
    await Future.wait<void>([
      editors.open(local).then<void>((value) => record = value),
      journal.load(local),
      if (!subscriptions.owns(next.key)) _watch(version, next.target),
    ], eagerError: true);
    if (!_valid(version)) return;
    if (!subscriptions.owns(next.key) ||
        !directory.allowed(next.target) ||
        local != next.target.localKey(directory.status)) {
      throw const ClientFailure('grant_denied');
    }
    editor = record;
    _opening = _departing = null;
    activeTarget = SessionTarget({
      ...next.target.pointer,
      'bindingInstance': directory.instance,
    });
    _recent.remove(next.key);
    _recent[next.key] = activeTarget!;
    if (_recent.length > 16) _recent.remove(_recent.keys.first);
    current = next;
    selecting = false;
    historyProgress.value = null;
    selected.value = next.key;
    _notify();
    unawaited(
      records
          .save('active-v1', {
            ...activeTarget!.pointer,
            'scope': recordKey('scope', local),
          })
          .catchError((Object _) {}),
    );
    // Close the gap between the first snapshot and stream registration.
    // Start the read before the next paint. Live hints remain frame-limited.
    refresh.request(immediate: true);
    if (pending) unawaited(reconcileWrite());
  }

  void _replace(Json fresh) {
    final old = current;
    if (old == null || !online) return;
    final next = old.refresh(fresh);
    if (identical(next, old)) return;
    current = next;
    if (next.sameContent(old)) return;
    if (!next.sameView(old.value) || !next.writable) attachments.clear();
    _notify(transcriptOnly: next.onlyDraftsChanged(old));
  }

  Future<void> sync() async {
    final old = current;
    final version = _selection;
    if (old == null || !online) return;
    try {
      bool valid() => _valid(version) && online;
      final tag = old.rowsTag;
      final reply = await _openRequests.snapshot(
        old.key,
        valid,
        opening: false,
        rowsTag: tag,
      );
      if (!valid()) return;
      final fresh = object(reply['session']);
      try {
        if (fresh['rowsUnchanged'] == true &&
            (tag.isEmpty || tag != fresh['rowsTag'])) {
          throw const ClientFailure('missing_window');
        }
        _replace(fresh);
      } on ClientFailure catch (error) {
        if (error.code != 'missing_window' || tag.isEmpty) rethrow;
        // A concurrent write may have replaced the referenced window.
        // Re-read once without a tag. Never retry the write.
        final full = await _openRequests.snapshot(
          old.key,
          valid,
          opening: false,
        );
        if (!valid()) return;
        final value = object(full['session']);
        if (value['rowsUnchanged'] == true)
          throw const ClientFailure('invalid_response');
        _replace(value);
      }
      if (pending && !_busy.containsKey(scope)) await reconcileWrite();
    } on ClientFailure catch (e) {
      if (!_valid(version)) return;
      if (e.code == 'stale_binding') directory.forgetBinding(old.target);
      if (e.revoked || e.code == 'changed') leave();
      message = e.message;
      _notify();
    }
  }

  Future<void> older() => _history();
  Future<void> seekHistory(String position) => _history(position: position);
  Future<void> continueHistory() => _history(fill: true);

  Future<void> _history({String? position, bool fill = false}) async {
    final old = current, version = _selection;
    if (!online ||
        old == null ||
        loadingOlder ||
        (!fill && old.value['hasMore'] != true))
      return;
    loadingOlder = true;
    _notify();
    try {
      bool valid() =>
          _valid(version) &&
          online &&
          old.sameView(current!.value) &&
          current!.value['next'] == old.value['next'] &&
          current!.value['cut'] == old.value['cut'];
      Future<Json> read(String before) async {
        if (!valid()) throw const ClientFailure('changed');
        return api.read(old.key, 'history', {
          'before': before,
          'through': string(old.value['cut']),
        });
      }

      final window = HistoryWindow(old, read);
      final result = fill
          ? await window.continueFromGap()
          : position != null
          ? await window.seek(position)
          : old.prepend(await read(string(old.value['next'])));
      if (!valid() || !identical(current!.value['rows'], old.value['rows']))
        return;
      current = SessionSnapshot({
        ...current!.value,
        for (final field in ['rows', 'next', 'hasMore', 'expandedHistory'])
          field: result.value[field],
      });
    } on ClientFailure catch (e) {
      if (!_valid(version)) return;
      if (e.revoked) leave();
      message = e.message;
      if (e.code == 'stale_cursor') refresh.request();
    } finally {
      if (_valid(version)) {
        loadingOlder = false;
        _notify();
      }
    }
  }

  void visibility(bool visible) {
    refresh.visibility(visible);
    if (!visible) {
      unawaited(editors.flush().catchError((Object _) {}));
      return;
    }
    if (directory.online) unawaited(directory.refresh());
  }

  void addAttachments(List<Json> items) {
    if (!writable) return;
    attachments.addAll(items);
    _notify();
  }

  void removeAttachment(int index) {
    if (index < 0 || index >= attachments.length) return;
    attachments.removeAt(index);
    _notify();
  }

  @override
  void dispose() {
    _closed = true;
    _selection++;
    directory.onChanged = null;
    directory.retainsAccess = null;
    directory.onInvalidated = null;
    directory.onReconciled = null;
    refresh.reset();
    subscriptions.reset();
    _controls.dispose();
    selected.dispose();
    historyProgress.dispose();
    super.dispose();
  }
}
