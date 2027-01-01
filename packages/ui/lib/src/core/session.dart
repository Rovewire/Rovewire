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
import 'transcript.dart';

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
      if (key.isEmpty) return;
      if (key == current?.key) refresh.request();
      if (key == _opening?.key) _confirmSnapshot = true;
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
  SessionTarget? get openingTarget => selecting ? _opening : null;
  bool get replacingBinding => _opening?.key == _departing?.key;
  final _recent = <String, SessionTarget>{};
  // A reconnect may replay a pre-withdrawal baseline. Keep only removed
  // field identities for recent views, never a snapshot or its contents.
  final _withdrawals = <String, TranscriptRestrictions>{};

  String _withdrawalKey(SessionSnapshot s, String local, String instance) =>
      recordKey('view', identity([local, transcriptScope(s.value, instance)]));

  void _rememberWithdrawals() {
    final s = current, key = scope, owner = activeTarget;
    if (s == null || key == null || owner == null || s.restrictions.isEmpty)
      return;
    final id = _withdrawalKey(s, key, owner.bindingInstance);
    _withdrawals.remove(id);
    _withdrawals[id] = s.restrictions;
    if (_withdrawals.length > 16) _withdrawals.remove(_withdrawals.keys.first);
  }

  SessionSnapshot _restoreWithdrawals(SessionSnapshot s, String local) {
    if (_withdrawals.isEmpty) return s;
    final id = _withdrawalKey(s, local, directory.instance);
    final prior = _withdrawals[id];
    return prior == null ? s : SessionSnapshot(s.value, restrictions: prior);
  }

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
  // A view can change and then return to the same identifiers between
  // starting a read and publishing it. Compare its lifetime as well.
  int _viewRevision = 0, _snapshotRead = 0;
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
    _rememberWithdrawals();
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
        if (!target.readOnly && !directory.allowed(target, write: true)) {
          // Drop the writable surface before awaiting a new authorized page.
          if (row == null || string(row['boundKey']).isEmpty) {
            leave();
          } else {
            await open(row, restore: true);
          }
        } else if (row != null &&
            row['boundKey'] != null &&
            (row['boundKey'] != target.key ||
                row['sessionId'] != target.sessionId)) {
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
    final address = SessionTarget(saved);
    final target =
        saved['scope'] == recordKey('scope', address.localKey(directory.status))
        ? address.forRestore(directory.status)
        : address;
    // Keep only the pointer through an incomplete local inventory. The
    // content and editor stay detached until all normal grant checks pass.
    if (!target.remote &&
        directory.restoringAgent(target.host) &&
        (!directory.allowed(target) || directory.rowFor(target) == null)) {
      _restore = saved;
      return;
    }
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

  bool _confirmSnapshot = true;

  int _begin(SessionTarget target, {bool subscribed = false}) {
    _rememberWithdrawals();
    _selection++;
    _confirmSnapshot = !subscribed;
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
    final readOnly = !directory.allowed(target, write: true);
    if (!restore &&
        current != null &&
        target.sameBinding(current!.value) &&
        current!.target.readOnly == readOnly &&
        online)
      return;
    final version = _begin(target);
    try {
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
      final incoming = object(result['session']);
      final next = SessionSnapshot(
        readOnly && incoming['mode'] == 'continue'
            ? {...incoming, 'mode': 'read'}
            : incoming,
      );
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
      editors
          .openWithSources(
            local,
            next.target.mergedDrafts(directory.status, next.value),
          )
          .then<void>((value) => record = value),
      journal.load(local),
      if (!subscriptions.owns(next.key)) _watch(version, next.target),
    ], eagerError: true);
    if (!_valid(version)) return;
    final opening = _opening;
    if (opening != null && opening.key.isNotEmpty) {
      final row = directory.rowFor(opening);
      if (row == null ||
          row['boundKey'] != opening.key ||
          row['sessionId'] != opening.sessionId) {
        throw const ClientFailure('changed');
      }
    }
    if (!subscriptions.owns(next.key) ||
        !directory.allowed(next.target) ||
        !next.target.readOnly && !directory.allowed(next.target, write: true) ||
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
    current = _restoreWithdrawals(next, local);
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
    // A baseline on an existing subscription only needs a second read
    // if a change arrived while the old view was detached.
    if (_confirmSnapshot) refresh.request(immediate: true);
    if (pending) unawaited(reconcileWrite());
  }

  void _replace(Json fresh) {
    final old = current;
    if (old == null || !online) return;
    final readOnly = !directory.allowed(old.target, write: true);
    final next = old.refresh(
      readOnly && fresh['mode'] == 'continue'
          ? {...fresh, 'mode': 'read'}
          : fresh,
    );
    if (identical(next, old)) return;
    if (!next.sameView(old.value)) {
      _rememberWithdrawals();
      current = _restoreWithdrawals(next, scope!);
      _viewRevision++;
      loadingOlder = false;
      attachments.clear();
      if (next.target.readOnly != old.target.readOnly) {
        activeTarget = SessionTarget({
          ...next.target.pointer,
          'bindingInstance': directory.instance,
        });
        _recent.remove(old.key);
      }
    } else {
      current = next;
      if (next.sameContent(old)) return;
      if (!next.writable) attachments.clear();
    }
    _notify(transcriptOnly: next.onlyDraftsChanged(old));
  }

  // The service discarded this view. Detach before awaiting the new page,
  // even if the binding and history cut are unchanged. Retry only the GET.
  Future<void> _readBaseline(SessionSnapshot old, {Json? expected}) async {
    // The saved pointer deliberately omits the peer's process identity.
    final target = SessionTarget({
      ...old.value,
      'bindingInstance': directory.instance,
    });
    final version = _begin(target, subscribed: subscriptions.owns(old.key));
    try {
      final full = await _openRequests.snapshot(
        old.key,
        () => _valid(version) && directory.allowed(target),
        opening: false,
      );
      if (!_valid(version)) return;
      final value = object(full['session']);
      final limited =
          target.readOnly || !directory.allowed(target, write: true);
      final next = SessionSnapshot(
        limited && value['mode'] == 'continue'
            ? {...value, 'mode': 'read'}
            : value,
      );
      if (value['rowsUnchanged'] == true ||
          !target.sameBinding(value) ||
          limited && !next.target.readOnly ||
          expected != null && !next.sameView(expected)) {
        throw const ClientFailure('changed');
      }
      await _install(version, next);
    } catch (error) {
      _openError(version, error);
    }
  }

  bool _expiredView(ClientFailure error) =>
      error.code == 'stale_cursor' || error.code == 'cursor_expired';

  Future<void> sync() async {
    final old = current;
    final version = _selection, view = _viewRevision;
    if (old == null || !online) return;
    final read = ++_snapshotRead;
    bool valid() =>
        _valid(version) &&
        view == _viewRevision &&
        read == _snapshotRead &&
        online;
    try {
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
        if (!old.sameView(fresh)) {
          if (!old.target.sameBinding(fresh))
            throw const ClientFailure('changed');
          await _readBaseline(old, expected: fresh);
          return;
        }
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
      if (!valid()) return;
      if (_expiredView(e)) {
        await _readBaseline(old);
        return;
      }
      if (e.code == 'stale_binding') directory.forgetBinding(old.target);
      if (e.revoked || e.code == 'changed') leave();
      message = e.message;
      _notify();
    }
  }

  Future<void> older({bool reportFailure = false}) =>
      _history(reportFailure: reportFailure);
  Future<void> seekHistory(String position) => _history(position: position);
  Future<void> continueHistory() => _history(fill: true);

  Future<void> _history({
    String? position,
    bool fill = false,
    bool reportFailure = false,
  }) async {
    final old = current, version = _selection, view = _viewRevision;
    if (!online ||
        old == null ||
        loadingOlder ||
        (!fill && old.value['hasMore'] != true))
      return;
    loadingOlder = true;
    _notify();
    bool ownsRead() => _valid(version) && view == _viewRevision;
    bool valid() =>
        ownsRead() &&
        online &&
        old.sameView(current!.value) &&
        current!.value['next'] == old.value['next'] &&
        current!.value['cut'] == old.value['cut'] &&
        identical(current!.value['rows'], old.value['rows']);
    try {
      Future<Json> read(String before) async {
        if (!valid()) throw const ClientFailure('changed');
        try {
          return await api.read(old.key, 'history', {
            'before': before,
            'through': string(old.value['cut']),
          });
        } on ClientFailure catch (error) {
          // A locally rejected seek does not invalidate the service view.
          if (valid() && _expiredView(error)) await _readBaseline(old);
          rethrow;
        }
      }

      final window = HistoryWindow(old, read);
      final result = fill
          ? await window.continueFromGap()
          : position != null
          ? await window.seek(position)
          : old.prepend(await read(string(old.value['next'])));
      if (!valid()) return;
      current = identical(current, old)
          ? result
          : current!.withHistory(result.value);
    } on ClientFailure catch (e) {
      if (!valid()) return;
      if (e.revoked) leave();
      if (e.code == 'stale_cursor') refresh.request();
      // The timeline owns the inline retry. Keep stale selections silent.
      if (reportFailure && !e.revoked) rethrow;
      message = e.message;
    } finally {
      if (ownsRead()) {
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
