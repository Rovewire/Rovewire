part of 'conversation.dart';

extension _EarlierHistory on _ConversationState {
  // A folded group can absorb a whole page without moving the loader.
  // At the hard edge the wheel still fires, but Scrollable has no delta.
  // Observe that intent without consuming the signal or driving the scroll.
  void _edgeWheel(PointerSignalEvent event) {
    if (event is! PointerScrollEvent ||
        !_data.hasMore ||
        event.scrollDelta.dy.abs() <= event.scrollDelta.dx.abs() ||
        HardwareKeyboard.instance.isShiftPressed ||
        HardwareKeyboard.instance.isControlPressed)
      return;
    final p = _position;
    if (p == null || !p.hasContentDimensions || p.extentBefore > .5) return;
    _towardOlder = event.scrollDelta.dy < 0;
    if (_towardOlder) {
      _schedule();
      WidgetsBinding.instance.ensureVisualUpdate();
    }
  }

  // The cache can build the loader long before it is visible. Only a real
  // upward scroll may admit a read, and only once per visible page cursor.
  void _checkOlder() {
    final requested = _towardOlder;
    _towardOlder = false;
    if (!_data.hasMore || !_data.bindingReady) return;
    final rect = _bounds(_olderKey.currentContext);
    if (rect == null ||
        rect.bottom <= (_searching ? _searchClearance : 0) ||
        rect.top >= _height) {
      _atLoader = false;
      return;
    }
    if (!requested ||
        _atLoader ||
        _loadFailed ||
        _pending != null ||
        _restorePages != null ||
        _fetching ||
        config.loadingOlder ||
        !TickerMode.valuesOf(pane).enabled)
      return;
    unawaited(_older());
  }

  Future<void> _older() async {
    if (_fetching ||
        config.loadingOlder ||
        !_data.hasMore ||
        _restorePages != null)
      return;
    _stopFollowingMotion();
    final revision = _revision;
    _atLoader = true;
    _following = false;
    _capture();
    update(() {
      _fetching = true;
      _loadFailed = false;
    });
    try {
      await config.onOlder();
    } catch (_) {
      if (mounted && revision == _revision) _loadFailed = true;
    } finally {
      if (mounted && revision == _revision) update(() => _fetching = false);
    }
  }

  // The first group may begin half-way through a turn. Older steps change
  // its first ID, but its trailing step still identifies this boundary.
  String? _joinLeadingGroup(TimelineGroup old) {
    if (_rows.byId.containsKey(old.id)) return null;
    final end = old.steps.last.id;
    for (final row in _rows.history) {
      final group = row.item;
      if (group is! TimelineGroup || group.steps.last.id != end) continue;
      final expanded = _expanded.remove(old.id);
      if (expanded != null) _expanded[group.id] = expanded;
      final page = _pages.remove(old.id);
      if (page != null) _pages[group.id] = page;
      if (_chosenRow == old.id) _chosenRow = group.id;
      if (_saved?.id == old.id) _saved = (id: group.id, top: _saved!.top);
      if (_pending?.id == old.id) _pending = (id: group.id, top: _pending!.top);
      return group.id;
    }
    return null;
  }

  void _fetchAnchor(_RestorePages pages) {
    if (pages.busy || _fetching || config.loadingOlder || !_data.bindingReady)
      return;
    final cursor = _data.before.isNotEmpty
        ? _data.before
        : _data.history.firstOrNull?.id ?? '';
    // A completed seek can schedule a frame before its parent publishes the
    // new snapshot. Give that frame a chance to lay out, without reading twice.
    if (_data.hasMore &&
        !pages.failed &&
        pages.visited.contains(cursor) &&
        !pages.awaitingLayout) {
      pages.awaitingLayout = true;
      _schedule();
      WidgetsBinding.instance.ensureVisualUpdate();
      return;
    }
    if (!_data.hasMore ||
        pages.failed ||
        pages.visited.length >= _RestorePages.limit ||
        !pages.visited.add(cursor)) {
      _restorePages = null;
      _bottom(immediate: true);
      return;
    }
    pages.awaitingLayout = false;
    pages.busy = true;
    unawaited(_readAnchorPage(pages));
  }

  Future<void> _readAnchorPage(_RestorePages pages) async {
    try {
      final seek = config.onSeekHistory;
      final target = BigInt.tryParse(pages.position ?? '');
      final before = BigInt.tryParse(_data.before);
      if (seek != null &&
          pages.visited.length == 1 &&
          target != null &&
          before != null &&
          before - target > BigInt.from(50)) {
        await seek(pages.position!);
      } else {
        await config.onOlder();
      }
    } catch (_) {
      pages.failed = true;
    } finally {
      if (mounted && _restorePages == pages) {
        pages.busy = false;
        _schedule();
        WidgetsBinding.instance.ensureVisualUpdate();
      }
    }
  }
}
