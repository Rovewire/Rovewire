import 'dart:async';
import 'package:flutter/scheduler.dart';

/// One active read and at most one trailing refresh, regardless of event rate.
/// Only change hints are coalesced. A command result bypasses this queue.
class SnapshotRefresh {
  SnapshotRefresh(this.fetch);
  final Future<void> Function() fetch;
  int? _frame;
  Duration? _lastStarted;
  int _generation = 0;
  bool _running = false, _dirty = false, _visible = true;
  void request({bool immediate = false}) {
    _dirty = true;
    if (!_visible || _running || _frame != null) return;
    final generation = _generation;
    // Dispatch the first hint between paints immediately. An extra frame
    // before starting the transport also delays painting the response.
    final scheduler = SchedulerBinding.instance;
    if (immediate || _lastStarted != scheduler.currentSystemFrameTimeStamp) {
      unawaited(_read(generation));
      return;
    }
    _frame = scheduler.scheduleFrameCallback((_) {
      _frame = null;
      unawaited(_read(generation));
    });
  }

  Future<void> _read(int generation) async {
    if (generation != _generation || !_visible) return;
    _dirty = false;
    _lastStarted = SchedulerBinding.instance.currentSystemFrameTimeStamp;
    _running = true;
    try {
      await fetch();
    } finally {
      if (generation == _generation) {
        _running = false;
        if (_dirty) request();
      }
    }
  }

  void visibility(bool visible) {
    if (visible == _visible) return;
    _visible = visible;
    if (visible) request();
  }

  void reset() {
    _generation++;
    if (_frame != null)
      SchedulerBinding.instance.cancelFrameCallbackWithId(_frame!);
    _lastStarted = null;
    _dirty = _running = false;
    _frame = null;
  }
}

class SubscriptionQueue {
  SubscriptionQueue(this.toggle);
  final Future<void> Function(String key, bool visible) toggle;
  String? _desired, _active;
  Future<void> _barrier = Future.value();
  int _revision = 0;
  bool owns(String key) => _desired == key && _active == key;
  Future<void> show(String? key, {bool Function()? current}) {
    _desired = key;
    final version = _revision;
    final next = _barrier.then((_) async {
      if (version != _revision ||
          key != _desired ||
          _active == _desired ||
          current?.call() == false)
        return;
      final target = _desired;
      await toggle(target ?? _active!, target != null);
      if (version == _revision) _active = target;
    });
    _barrier = next.catchError((Object _) {});
    return next;
  }

  void reset() {
    _revision++;
    _desired = _active = null;
    _barrier = Future.value();
  }
}
