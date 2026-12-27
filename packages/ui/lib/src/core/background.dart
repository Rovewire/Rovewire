import 'dart:async';
import 'dart:convert';
import 'package:flutter/foundation.dart';
import 'channel.dart';
import 'identity.dart';
import 'json.dart';
import 'session.dart';

/// Background status is scoped to an authorized turn. Text deltas do not
/// restart polling, and a later page cannot retain rows from a revoked grant.
class BackgroundTasks extends ValueNotifier<Json?> {
  BackgroundTasks(this.session) : super(null) {
    session.addListener(_update);
    _update();
  }
  final SessionController session;
  Timer? _next;
  Object? _owner, _turn;
  bool _closed = false, _visible = true;
  int _epoch = 0;
  bool _agents = false, _jobs = false;
  int? _inflight;
  void visibility(bool visible) {
    if (_visible == visible) return;
    _visible = visible;
    _update();
  }

  Object _signature(SessionSnapshot s) => (
    s.running,
    object(s.value['controls'])['turn_id'],
    s.value['activeAttemptId'],
  );
  void _update() {
    if (_closed) return;
    final s = session.current;
    final agents = s?.supports('agent.list') == true;
    final jobs = s?.supports('job.list') == true;
    final owner =
        s == null || !_visible || !session.online || (!agents && !jobs)
        ? null
        : (
            session.selection,
            session.directory.instance,
            s.key,
            s.value['epoch'],
            s.value['viewId'],
            s.value['mode'],
            object(s.value['permissions'])['current'],
            agents,
            jobs,
          );
    if (owner != _owner) {
      _epoch++;
      _next?.cancel();
      _agents = agents;
      _jobs = jobs;
      _owner = owner;
      _turn = null;
      value = null;
    }
    if (owner == null ||
        s == null ||
        _inflight == _epoch ||
        _signature(s) == _turn)
      return;
    unawaited(_read(s, _epoch));
  }

  bool _valid(int epoch) =>
      !_closed && epoch == _epoch && _visible && session.online;
  Future<(List<Json>, bool)> _list(
    SessionSnapshot s,
    int epoch,
    bool agents,
  ) async {
    final rows = <Json>[], ids = <String>{}, pages = <String>{};
    var partial = false, page = '';
    String label(Object? v, int max) {
      final value = string(v).trim();
      return value.length <= max ? value : value.substring(0, max);
    }

    for (int i = 0; i < 3 && _valid(epoch); i++) {
      try {
        final data = await session.api
            .resource(
              s.key,
              s.target.sessionId,
              agents ? 'agent.list' : 'job.list',
              {if (page.isNotEmpty) 'page': page},
            )
            .timeout(const Duration(seconds: 8));
        if (!_valid(epoch)) return (<Json>[], false);
        final entries = objects(data[agents ? 'agents' : 'jobs']);
        final room = 128 - rows.length;
        partial = partial || data['truncated'] == true || entries.length > room;
        for (final item in entries.take(room)) {
          final id = string(item[agents ? 'agent_id' : 'job_id']);
          final kind = label(item['kind'], 256), state = string(item['state']);
          final valid = agents
              ? const {'accepted', 'resident', 'inactive'}.contains(state)
              : kind.isNotEmpty &&
                    const {
                      'running',
                      'stopping',
                      'completed',
                      'killed',
                      'failed',
                    }.contains(state);
          if (!valid || id.isEmpty || !ids.add(id)) {
            partial = true;
            continue;
          }
          rows.add({
            'state': state,
            if (agents)
              'label': label(item['label'], 256)
            else ...{
              'kind': kind,
              'progress': label(item['progress'], 512),
            },
          });
        }
        if (data['has_more'] != true || entries.length > room)
          return (rows, partial);
        page = string(data['next']);
        if (page.isEmpty || rows.length >= 128 || !pages.add(page)) break;
      } on ClientFailure catch (e) {
        if (_valid(epoch) &&
            (e.revoked || e.code == 'unsupported_capability')) {
          if (agents) {
            _agents = false;
          } else {
            _jobs = false;
          }
        }
        return (<Json>[], true);
      } on TimeoutException {
        return (<Json>[], true);
      }
    }
    return (rows, true);
  }

  Future<void> _read(SessionSnapshot s, int epoch) async {
    _inflight = epoch;
    _next?.cancel();
    _turn = _signature(s);
    final empty = (<Json>[], false);
    final agents = _agents ? await _list(s, epoch, true) : empty;
    if (!_valid(epoch)) return;
    final jobs = _jobs ? await _list(s, epoch, false) : empty;
    if (!_valid(epoch)) return;
    _inflight = null;
    if (_turn != _signature(session.current!)) {
      _update();
      return;
    }
    final next = agents.$1.isEmpty && jobs.$1.isEmpty
        ? null
        : <String, dynamic>{
            'key': s.key,
            'agents': agents.$1,
            'partialAgents': agents.$2,
            'jobs': jobs.$1,
            'partialJobs': jobs.$2,
          };
    if (!mapEquals(next, value) && jsonEncode(value) != jsonEncode(next))
      value = next;
    if ((_agents || _jobs) &&
        (s.running ||
            agents.$1.any((v) => v['state'] != 'inactive') ||
            jobs.$1.any(
              (v) => const {'running', 'stopping'}.contains(v['state']),
            ))) {
      _next = Timer(const Duration(seconds: 5), () {
        if (_valid(epoch)) unawaited(_read(session.current!, epoch));
      });
    }
  }

  @override
  void dispose() {
    _closed = true;
    _next?.cancel();
    session.removeListener(_update);
    super.dispose();
  }
}
