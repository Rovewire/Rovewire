part of 'conversation.dart';

/// A stable position is a visible block and its offset, not a percentage of
/// the history. The tail can grow while this block stays still.
typedef _Anchor = ({String id, double top});

/// One restore attempt owns a bounded sequence of older-page requests.
/// A new gesture, pane or view invalidates the whole sequence.
class _RestorePages {
  _RestorePages([this.position]);
  final String? position;
  static const limit = 8;
  final visited = <String>{};
  bool busy = false, failed = false, awaitingLayout = false;
}

typedef _Bookmark = ({
  bool follow,
  bool unread,
  _Anchor? anchor,
  String? position,
  String last,
  int length,
});

class _Row {
  _Row(
    this.item,
    this.turn, {
    this.block,
    this.doc,
    this.index = 0,
    this.last = true,
  }) : id = index == 0 ? item.id : '${item.id}/part/$index';
  final TimelineItem item;
  final int turn, index;
  final String id;
  final ReadingBlock? block;
  final ReadingDocument? doc;
  final bool last;
}

class _Rows {
  _Rows(this.cache);
  final MarkdownCache cache;
  final history = <_Row>[], tail = <_Row>[];
  final byId = <String, int>{};
  int get length => history.length + tail.length;
  _Row operator [](int i) =>
      i < history.length ? history[i] : tail[i - history.length];
  int _turn = -1;
  void update(
    TimelineData data, {
    required bool rebuild,
    required bool outgoing,
  }) {
    for (final row in tail) {
      byId.remove(row.id);
      byId.remove(row.item.id);
    }
    tail.clear();
    if (rebuild) {
      history.clear();
      byId.clear();
      _turn = -1;
      if (data.hasMore) _add(history, const TimelineNotice('older', '', ''));
      for (final item in data.history) {
        if (item is TimelineMessage && item.user) _turn++;
        _add(history, item);
      }
    }
    if (outgoing) _add(tail, const TimelineNotice('outgoing', '', ''));
    for (final item in data.live) {
      _add(tail, item);
    }
    if (length == 0) _add(tail, const TimelineNotice('empty', '', ''));
  }

  void _add(List<_Row> target, TimelineItem item) {
    byId[item.id] = length;
    // Short messages stay completely unparsed until they reach the viewport.
    // A single huge reply is itself a lazy list, including its code fences.
    if (item is TimelineMessage &&
        (!item.user || item.text.length > 4096) &&
        (item.text.length > 2048 ||
            item.text.length > 80 &&
                '\n'.allMatches(item.text).take(36).length >= 36)) {
      final doc = item.user ? null : cache.read(item.id, item.text);
      final blocks =
          doc?.blocks ??
          textRuns(item.text).map((r) => ReadingBlock('text', r)).toList();
      if (blocks.isNotEmpty) {
        for (final (i, block) in blocks.indexed) {
          final row = _Row(
            item,
            _turn,
            block: block,
            doc: doc,
            index: i,
            last: i == blocks.length - 1,
          );
          byId[row.id] = length;
          target.add(row);
        }
        return;
      }
    }
    target.add(_Row(item, _turn));
  }
}

class _ConversationState extends State<ConversationTimeline> {
  ConversationTimeline get config => widget;
  BuildContext get pane => context;
  void update(VoidCallback change) => setState(change);
  void _quote(String text) => widget.onQuote(text);
  void _link(String value) => widget.onLink(value);
  Future<void> _copyText(String text) => widget.onCopy!(text);
  final _fallback = TimelineController();
  TimelineController get _commands => widget.timelineController ?? _fallback;
  TimelineData get _data => widget.data;
  final _rows = _Rows(MarkdownCache());
  final _window = GlobalKey();
  final _mountedRows = <String, _MountedState>{};
  final _expanded = <String, bool>{};
  final _pages = <String, int>{};
  final _openFiles = <String, ({String revision, int index})>{};
  final _query = TextEditingController();
  final _findFocus = FocusNode(debugLabel: 'Find in conversation');
  final _turn = ValueNotifier(-1);
  final _button = ValueNotifier((visible: false, unread: false));
  final _railVisible = ValueNotifier(false);
  _TurnRail? _turnRail;
  final _selection = ValueNotifier('');
  final _matches = <_Hit>[];
  int _historyHits = 0;
  int _current = -1, _origin = 0, _revision = 0, _seam = 0;
  bool _aligning = false;
  bool _fromEnd = false, _searching = false, _following = true, _unread = false;
  bool _programmatic = false,
      _scheduled = false,
      _fetching = false,
      _loadFailed = false;
  _Anchor? _saved, _pending;
  String? _chosenRow;
  bool _publishBookmark = false;
  _RestorePages? _restorePages;
  Object? _motion;
  bool _smoothFollow = false;

  Json _bookmark([TimelineData? source]) {
    final data = source ?? _data;
    final anchor = _pending ?? _saved;
    if (!_following &&
        anchor != null &&
        (_restorePages != null ||
            (_rows.byId[anchor.id] ?? _rows.history.length) <
                _rows.history.length) &&
        anchor.id != 'older' &&
        anchor.id != 'history-gap') {
      final index = _rows.byId[anchor.id];
      final item = index == null ? null : _rows[index].item;
      final position = item is TimelineGroup
          ? item.steps.first.cursor
          : item?.cursor ?? _restorePages?.position;
      return readingBookmark({
        if (position != null) 'position': position,
        'v': 1,
        'follow': false,
        'id': anchor.id,
        'offset': anchor.top,
        'view': data.bookmarkView,
        'tail': data.bookmarkTail,
        'unread': _unread,
      });
    }
    return const {'v': 1, 'follow': true};
  }

  void _takeBookmark([String? position]) {
    _restorePages = null;
    _publishBookmark = false;
    final staged = _commands._staged;
    _commands._staged = null;
    if (staged != null) {
      final same =
          staged['view'] == null || staged['view'] == _data.bookmarkView;
      position = staged['view'] == _data.bookmarkView
          ? staged['position'] as String?
          : null;
      _pending = staged['follow'] == false && same
          ? (id: staged['id'] as String, top: staged['offset'] as double)
          : null;
      _lastId = _data.activity.id;
      _lastLength = _data.activity.length;
      _unread =
          staged['unread'] == true ||
          staged['tail'] != null && staged['tail'] != _data.bookmarkTail;
      _publishBookmark = !same || _unread && staged['unread'] != true;
    }
    final index = _rows.byId[_pending?.id];
    if (_pending != null &&
        index == null &&
        _data.hasMore &&
        _pending!.id != 'older') {
      _restorePages = _RestorePages(position);
    } else if (_pending != null &&
        (index == null ||
            index >= _rows.history.length ||
            _pending?.id == 'older')) {
      _pending = null;
      _publishBookmark = true;
    }
    _saved = _pending;
    _chosenRow = _pending?.id;
    _following = _pending == null;
    if (_following) _unread = false;
    _setOrigin(_rows.byId[_pending?.id] ?? _rows.length - 1);
  }

  // The host may notify listeners before its Future completes. Only inspect
  // the updated cursor after the corresponding frame has been laid out.
  void _fetchAnchor(_RestorePages pages) {
    if (pages.busy || _fetching || widget.loadingOlder || !_data.bindingReady)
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
      final seek = widget.onSeekHistory;
      final target = BigInt.tryParse(pages.position ?? '');
      final before = BigInt.tryParse(_data.before);
      if (seek != null &&
          pages.visited.length == 1 &&
          target != null &&
          before != null &&
          before - target > BigInt.from(50)) {
        await seek(pages.position!);
      } else {
        await widget.onOlder();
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

  void _restore() {
    _stopFollowingMotion();
    _move(0);
    setState(() {
      _seam++;
      _takeBookmark();
    });
    _schedule();
  }

  String? _selectedStep;
  String _lastId = '';
  int _lastLength = 0;
  double _width = 0, _height = 0;
  FocusNode? _previousFocus;

  @override
  void initState() {
    super.initState();
    _commands._state = this;
    _reset();
  }

  void _reset() {
    _revision++;
    _motion = null;
    _smoothFollow = false;
    _aligning = false;
    _expanded.clear();
    _pages.clear();
    _openFiles.clear();
    _mountedRows.clear();
    _rows.cache.clear();
    _rows.update(_data, rebuild: true, outgoing: widget.outgoing != null);
    _selection.value = '';
    _turnRail = null;
    _fetching = _loadFailed = _searching = false;
    _query.clear();
    _matches.clear();
    _current = -1;
    _selectedStep = null;
    _previousFocus = null;
    final bookmark = _commands._positions.remove(_data.view);
    _following = bookmark?.follow ?? true;
    _saved = _pending = _following ? null : bookmark?.anchor;
    _lastId = bookmark?.last ?? '';
    _lastLength = bookmark?.length ?? 0;
    _unread = bookmark?.unread ?? false;
    _takeBookmark(bookmark?.position);
    _tail();
    _schedule();
  }

  void _tail() {
    final last = _data.activity;
    if (!_following &&
        !_unread &&
        _lastId.isNotEmpty &&
        (last.id != _lastId || last.length > _lastLength)) {
      _unread = true;
      _publishBookmark = true;
    }
    _lastId = last.id;
    _lastLength = last.length;
  }

  void _remember(TimelineData data, TimelineController controller) {
    if (controller._state != this) return;
    controller._last = _bookmark(data);
    final positions = controller._positions;
    positions.remove(data.view);
    if (positions.length >= 16) positions.remove(positions.keys.first);
    positions[data.view] = (
      follow: _following,
      unread: _unread,
      anchor: _pending ?? _saved,
      position: controller._last['position'] as String?,
      last: _lastId,
      length: _lastLength,
    );
  }

  @override
  void didUpdateWidget(ConversationTimeline old) {
    super.didUpdateWidget(old);
    final prior = old.timelineController ?? _fallback;
    if (old.data.access != _data.access || prior != _commands) {
      _remember(old.data, prior);
      if (prior._state == this) prior._state = null;
      _commands._state = this;
      _reset();
      return;
    }
    if (old.data != widget.data || old.outgoing != widget.outgoing) {
      final history =
          old.data.history != _data.history ||
          old.data.hasMore != _data.hasMore;
      final originId = _rows[_origin].id;
      final canHold =
          !_following && _position?.isScrollingNotifier.value != true;
      if (history && canHold) _pending ??= _saved;
      final anchoredHistory =
          _pending != null &&
          _pending!.id != 'older' &&
          (_rows.byId[_pending!.id] ?? _rows.history.length) <
              _rows.history.length;
      _rows.update(_data, rebuild: history, outgoing: widget.outgoing != null);
      _tail();
      if (_following && _data.activity != old.data.activity) {
        _smoothFollow = true;
      }
      // Prepending a page only grows the reverse sliver. No sum of
      // estimated heights is used to adjust the reader's position.
      final retained = _rows.byId[originId];
      if (retained == null && canHold) _pending ??= _saved;
      final resolved = _rows.byId[_pending?.id];
      if (history &&
          anchoredHistory &&
          resolved == null &&
          _restorePages == null) {
        // A live snapshot can advance the newest window past a row being read.
        _restorePages = _RestorePages();
      }
      if (_restorePages != null &&
          resolved != null &&
          resolved < _rows.history.length) {
        _restorePages = null;
        _seam++;
        _setOrigin(resolved);
        _publishBookmark = true;
      } else if (retained != null &&
          (retained == 0 || _fromEnd || _rows.length - retained > 20)) {
        _origin = retained;
      } else {
        _setOrigin(_rows.byId[_pending?.id] ?? _rows.length - 1);
      }
      if (_searching) _indexSearch(reset: false, reuseHistory: !history);
    }
    _schedule();
  }

  @override
  void dispose() {
    _remember(_data, _commands);
    if (_commands._state == this) _commands._state = null;
    _query.dispose();
    _findFocus.dispose();
    _turn.dispose();
    _button.dispose();
    _railVisible.dispose();
    _selection.dispose();
    _fallback.dispose();
    super.dispose();
  }

  void _setOrigin(int index, {bool explicitTarget = false}) {
    // Above the seam Flutter lays children out in reverse growth direction,
    // below it in normal order. A distant jump never builds intervening rows.
    final room = math.max(20, (_height / 25).ceil() + 2);
    _origin = !explicitTarget && _rows.length < room * 2 ? 0 : index;
    _fromEnd = _origin > 0 && _origin >= _rows.length ~/ 2;
  }

  ScrollPosition? get _position => widget.controller.positions.length == 1
      ? widget.controller.position
      : null;

  Rect? _bounds(BuildContext? child) {
    if (child == null || !child.mounted) return null;
    final box = child.findRenderObject(),
        parent = _window.currentContext?.findRenderObject();
    if (box is! RenderBox ||
        parent is! RenderBox ||
        !box.attached ||
        !box.hasSize ||
        !parent.attached)
      return null;
    final point = box.localToGlobal(Offset.zero, ancestor: parent);
    return point.isFinite ? point & box.size : null;
  }

  Rect? _rect(String id) => _bounds(_mountedRows[id]?.context);
  void _capture() {
    if (_restorePages != null) return;
    final p = _position;
    if (p == null || !p.hasContentDimensions) return;
    final line = math.min(64.0, p.viewportDimension / 5);
    double best = double.infinity;
    int turn = -1;
    for (final element in _mountedRows.values) {
      final rect = _bounds(element.context);
      if (rect == null || rect.bottom <= 0 || rect.top >= p.viewportDimension)
        continue;
      final distance = rect.top > line
          ? rect.top - line
          : rect.bottom < line
          ? line - rect.bottom
          : 0.0;
      // A short located message can end above the reading line. Keep
      // that explicit target until the reader takes over scrolling.
      final row = element.widget.row;
      final chosen = !_following && row.id == _chosenRow;
      if (chosen || distance < best) {
        best = distance;
        turn = row.turn;
        if (!_following) _saved = (id: row.id, top: rect.top);
        if (chosen) break;
      }
    }
    final turns = _data.turns;
    if (turns.isNotEmpty)
      _turn.value = _following
          ? turns.length - 1
          : turn.clamp(0, turns.length - 1);
    _railVisible.value =
        turns.length > 1 ||
        turns.isNotEmpty && p.maxScrollExtent - p.minScrollExtent > 48;
    _button.value = (
      visible: !_following && p.extentAfter > 1,
      unread: _unread,
    );
    if (_publishBookmark && _pending == null) {
      _publishBookmark = false;
      widget.onBookmarkChanged?.call(Map.of(_bookmark()));
    }
  }

  bool _move(double offset) {
    final p = _position;
    if (p == null || !p.hasContentDimensions) return false;
    final next = offset.clamp(p.minScrollExtent, p.maxScrollExtent);
    if ((p.pixels - next).abs() < .5) return false;
    _programmatic = true;
    try {
      p.jumpTo(next);
    } finally {
      _programmatic = false;
    }
    return true;
  }

  void _stopFollowingMotion() {
    _smoothFollow = false;
    if (_motion == null) return;
    _motion = null;
    final p = _position;
    if (p == null || !p.hasPixels) return;
    _programmatic = true;
    try {
      p.jumpTo(p.pixels);
    } finally {
      _programmatic = false;
    }
  }

  // Let an in-flight scroll finish before targeting the newest extent.
  // Recreating an animation for every token starves the end of the curve.
  bool _animateTail(ScrollPosition p, {bool manual = false}) {
    final t = context.rw;
    if (t.reducedMotion ||
        !TickerMode.valuesOf(context).enabled ||
        p.extentAfter < 1 ||
        p.extentAfter >= p.viewportDimension * 2)
      return false;
    final token = _motion = Object();
    _programmatic = true;
    try {
      unawaited(
        p
            .animateTo(
              p.maxScrollExtent,
              duration: manual ? t.panel : t.fast,
              curve: manual ? RwTokens.panelCurve : RwTokens.quickCurve,
            )
            .whenComplete(() {
              if (!mounted || _motion != token) return;
              _motion = null;
              _schedule();
              WidgetsBinding.instance.ensureVisualUpdate();
            }),
      );
    } finally {
      _programmatic = false;
    }
    return true;
  }

  void _schedule([int passes = 0]) {
    if (_scheduled) return;
    _scheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _scheduled = false;
      if (!mounted) return;
      final p = _position;
      if (p == null || !p.hasContentDimensions) return;
      if (_motion != null) {
        if (!context.rw.reducedMotion && TickerMode.valuesOf(context).enabled)
          return;
        _stopFollowingMotion();
      }
      final pages = _restorePages;
      if (pages != null) {
        _fetchAnchor(pages);
        return;
      }
      bool moved = false;
      final target = _pending;
      if (_following) {
        if (p.isScrollingNotifier.value) return;
        _pending = null;
        if (_smoothFollow) {
          _smoothFollow = false;
          if (_animateTail(p)) return;
        }
        moved = _move(p.maxScrollExtent);
        if (!moved) _unread = false;
      } else if (target != null) {
        final rect = _rect(target.id);
        if (rect != null) {
          moved = _move(p.pixels + rect.top - target.top);
          if (!moved) _pending = null;
        } else {
          final index = _rows.byId[target.id];
          if (index == null) {
            _pending = null;
          } else if (index == _origin) {
            moved = _move((_fromEnd ? p.viewportDimension : 0) - target.top);
          } else {
            // The target is in a short, variably sized window. Walk only
            // the bounded visible neighbours, correcting after layout.
            for (final entry in _mountedRows.entries) {
              final i = _rows.byId[entry.key],
                  rect = _bounds(entry.value.context);
              if (i == null ||
                  rect == null ||
                  rect.top > p.viewportDimension ||
                  rect.bottom < 0)
                continue;
              moved = _move(
                p.pixels +
                    rect.top +
                    (index - i) * math.max(24, rect.height) -
                    target.top,
              );
              break;
            }
          }
        }
      }
      if (_aligning && _pending == null && !moved) {
        _aligning = false;
        moved = _alignMatch(p);
      }
      if (moved && passes < 8) {
        _schedule(passes + 1);
        return;
      }
      if (passes >= 8) _pending = null;
      _capture();
    });
  }

  bool _scroll(ScrollNotification n) {
    if (n.depth != 0 || n.metrics.axis != Axis.vertical) return false;
    if (_programmatic) return false;
    if (n is ScrollStartNotification ||
        n is UserScrollNotification && n.direction != ScrollDirection.idle ||
        n is ScrollUpdateNotification && n.dragDetails != null) {
      // Flutter has transferred ownership to this gesture or wheel event.
      // A late completion from the previous drive cannot re-enable follow.
      _motion = null;
      _chosenRow = null;
      _smoothFollow = false;
      _restorePages = null;
      _pending = null;
      _aligning = false;
      _following = false;
    }
    if (_motion != null) return false;
    if (n is ScrollEndNotification) _publishBookmark = true;
    if (n is ScrollUpdateNotification || n is ScrollEndNotification) {
      _restorePages = null;
      _pending = null;
      _aligning = false;
      _chosenRow = null;
      _following = n.metrics.extentAfter < 1;
      if (_following) {
        _unread = false;
        _saved = null;
      }
    }
    _schedule();
    return false;
  }

  void _bottom({bool immediate = false}) {
    _stopFollowingMotion();
    _restorePages = null;
    _aligning = false;
    _publishBookmark = true;
    _pending = null;
    _following = true;
    _chosenRow = null;
    _saved = null;
    final p = _position;
    if (p != null && p.hasContentDimensions) {
      if (_rows.length >= 40 && p.extentAfter >= p.viewportDimension * 2) {
        _seam++;
        _setOrigin(_rows.length - 1);
        _move(0);
      } else if (!immediate && _animateTail(p, manual: true)) {
        return;
      } else {
        _move(p.maxScrollExtent);
      }
    }
    _unread = false;
    _schedule();
    setState(() {});
  }

  void _go(int index, {double top = 12, bool find = false}) {
    if (index < 0 || index >= _rows.length) return;
    _stopFollowingMotion();
    _restorePages = null;
    _aligning = find;
    _publishBookmark = true;
    final id = _rows[index].id;
    _following = false;
    _chosenRow = id;
    _pending = (id: id, top: top);
    if (_rect(id) == null) {
      // Even a short list can span several screens when it contains images
      // or wrapped prose. Position from the target, never a sample row height.
      _seam++;
      _setOrigin(index, explicitTarget: true);
      _move(0);
    }
    setState(() {});
    _schedule();
  }

  /// Hold the clicked control still, including during reverse-sliver layout.
  void _disclose(BuildContext button, VoidCallback change) {
    _stopFollowingMotion();
    _restorePages = null;
    _chosenRow = null;
    final before = _bounds(button)?.top;
    _following = false;
    _pending = null;
    setState(change);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !button.mounted) return;
      final after = _bounds(button)?.top, p = _position;
      if (before != null && after != null && p != null)
        _move(p.pixels + after - before);
      if ((p?.extentAfter ?? 0) < 1) {
        _following = true;
        _unread = false;
      }
      _capture();
    });
  }

  Future<void> _older() async {
    if (_fetching ||
        widget.loadingOlder ||
        !_data.hasMore ||
        _restorePages != null)
      return;
    _stopFollowingMotion();
    final revision = _revision;
    _following = false;
    _capture();
    setState(() {
      _fetching = true;
      _loadFailed = false;
    });
    try {
      await widget.onOlder();
    } catch (_) {
      if (mounted && revision == _revision) _loadFailed = true;
    } finally {
      if (mounted && revision == _revision) setState(() => _fetching = false);
    }
  }

  Widget _sliver(bool before, double gutter, bool narrow, bool short) {
    int position(int i) => before ? _origin - 1 - i : _origin + i;
    return SliverList(
      key: ValueKey((before, _seam)),
      delegate: SliverChildBuilderDelegate(
        (context, i) {
          final n = position(i), row = _rows[n], t = context.rw;
          final first = n == 0, last = n == _rows.length - 1;
          final tablet = MediaQuery.sizeOf(context).width <= 980 && !narrow;
          final top = first && _searching
              ? _searchClearance
              : first
              ? (short
                    ? 6.0
                    : tablet
                    ? 16.0
                    : 18.0)
              : row.index != 0
              ? 0.0
              : short
              ? 12.0
              : narrow
              ? 15.0
              : 19 + t.density;
          final bottom = last
              ? (short
                    ? 10.0
                    : narrow
                    ? 20.0
                    : tablet
                    ? 16.0
                    : 26.0)
              : 0.0;
          return _Mounted(
            key: ValueKey(row.id),
            owner: this,
            row: row,
            padding: EdgeInsets.fromLTRB(gutter, top, gutter, bottom),
            narrow: narrow,
            short: short,
          );
        },
        childCount: before ? _origin : _rows.length - _origin,
        findChildIndexCallback: (key) {
          final n = key is ValueKey<String> ? _rows.byId[key.value] : null;
          if (n == null || before != (n < _origin)) return null;
          return before ? _origin - 1 - n : n - _origin;
        },
      ),
    );
  }

  Widget _viewport(BuildContext context, BoxConstraints constraints) {
    final width = constraints.maxWidth, height = constraints.maxHeight;
    if (_width != width || _height != height) {
      if (!_following) _pending ??= _saved;
      _width = width;
      _height = height;
      _schedule();
    }
    final t = context.rw;
    final app = MediaQuery.sizeOf(context);
    final narrow = app.width <= 780, short = app.height <= 420;
    final gutter = math.max(
      width < 500
          ? 16.0
          : width < 680
          ? 24.0
          : 36.0,
      (width - t.readingWidth) / 2,
    );
    final view = NotificationListener<ScrollMetricsNotification>(
      onNotification: (n) {
        if (n.depth == 0) _schedule();
        return false;
      },
      child: NotificationListener<ScrollNotification>(
        onNotification: _scroll,
        child: Scrollbar(
          controller: widget.controller,
          child: CustomScrollView(
            scrollBehavior: ScrollConfiguration.of(
              context,
            ).copyWith(scrollbars: false),
            key: ValueKey(_revision),
            controller: widget.controller,
            primary: false,
            center: ValueKey((false, _seam)),
            anchor: _fromEnd ? 1 : 0,
            scrollCacheExtent: const ScrollCacheExtent.pixels(220),
            slivers: [
              _sliver(true, gutter, narrow, short),
              _sliver(false, gutter, narrow, short),
            ],
          ),
        ),
      ),
    );
    return Stack(
      key: _window,
      fit: StackFit.expand,
      children: [
        SelectionArea(
          key: ValueKey(_revision),
          onSelectionChanged: (s) => _selection.value = s?.plainText ?? '',
          contextMenuBuilder: _selectionMenu,
          child: view,
        ),
        _rail(width, height),
        _floating(),
        if (_searching) _searchBar(width),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    if (_motion != null &&
        (t.reducedMotion || !TickerMode.valuesOf(context).enabled))
      _schedule();
    return CallbackShortcuts(
      bindings: {
        const SingleActivator(LogicalKeyboardKey.keyF, control: true): () =>
            _openSearch(null),
        const SingleActivator(LogicalKeyboardKey.keyF, meta: true): () =>
            _openSearch(null),
        if (_searching) ...{
          const SingleActivator(LogicalKeyboardKey.escape): _closeSearch,
          const SingleActivator(LogicalKeyboardKey.enter, shift: true): () =>
              _next(true),
          const SingleActivator(LogicalKeyboardKey.f3): () => _next(false),
          const SingleActivator(LogicalKeyboardKey.f3, shift: true): () =>
              _next(true),
        },
      },
      child: ColoredBox(
        color: t.l0,
        child: DefaultTextStyle.merge(
          style: TextStyle(
            fontSize: t.bodySize,
            height: 1.75,
            color: t.text,
            fontFamily: t.font,
            letterSpacing: 0,
            fontWeight: FontWeight.w400,
            fontFamilyFallback: RwTokens.fallback,
          ),
          child: LayoutBuilder(builder: _viewport),
        ),
      ),
    );
  }
}

class _Mounted extends StatefulWidget {
  const _Mounted({
    super.key,
    required this.owner,
    required this.row,
    required this.padding,
    required this.narrow,
    required this.short,
  });
  final _ConversationState owner;
  final _Row row;
  final EdgeInsets padding;
  final bool narrow, short;
  @override
  State<_Mounted> createState() => _MountedState();
}

/// Only mounted elements register geometry. Jumping through thousands of
/// messages does not allocate a GlobalKey or a layout observer per message.
class _MountedState extends State<_Mounted> {
  // Retain only mounted prose. Its callbacks resolve through the current
  // owner, so reusing an unchanged paragraph never captures an old binding.
  Record? _signature;
  Widget? _body;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _signature = null;
  }

  @override
  void initState() {
    super.initState();
    widget.owner._mountedRows[widget.row.id] = this;
  }

  @override
  void dispose() {
    final mountedRows = widget.owner._mountedRows;
    if (mountedRows[widget.row.id] == this) mountedRows.remove(widget.row.id);
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final owner = widget.owner, row = widget.row;
    final item = row.item;
    final signature =
        item is TimelineMessage && item.media.isEmpty && item.queueId == null
        ? (
            row.block ?? item.text,
            item.user,
            item.streaming && row.last,
            row.last,
            row.index > 0 ? row.doc?.blocks[row.index - 1].kind : null,
            !row.last ? row.doc?.blocks[row.index + 1].kind : null,
            widget.narrow,
            widget.short,
            owner.config.onCopy != null,
            owner._hit?.id == row.id ? owner._query.text : '',
          )
        : null;
    if (signature == null || signature != _signature) {
      _signature = signature;
      _body = owner._content(context, row, widget.narrow, widget.short, () {
        return (widget.row.item as TimelineMessage).text;
      });
    }
    return Padding(padding: widget.padding, child: _body);
  }
}
