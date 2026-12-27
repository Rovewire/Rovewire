part of 'panel.dart';

class _Tree extends StatefulWidget {
  const _Tree({
    required super.key,
    required this.read,
    required this.onDenied,
    required this.open,
    required this.selected,
    required this.label,
    required this.active,
  });
  final Future<Json> Function(Json) read;
  final VoidCallback onDenied;
  final ValueChanged<String> open;
  final String? selected;
  final String label;
  final bool active;
  @override
  State<_Tree> createState() => _TreeState();
}

class _TreeState extends State<_Tree> {
  final _search = TextEditingController();
  final _input = FocusNode(), _focus = FocusNode();
  final _scroll = RwScrollController(keepScrollOffset: false);
  late final TreeModel _tree;
  Timer? _debounce;
  int _cursor = 0, _savedCursor = 0;
  double _offset = 0, _track = 30;
  String? _at;
  bool get _composing =>
      _search.value.isComposingRangeValid &&
      !_search.value.composing.isCollapsed;
  bool get filtering => _tree.query.isNotEmpty;
  void focus() => _focus.requestFocus();

  @override
  void initState() {
    super.initState();
    _search.addListener(_filter);
    _focus.addListener(_redraw);
    _input.addListener(_redraw);
    _tree = TreeModel((body) => widget.read(body), _updated, (error) {
      if (_revoked(error)) widget.onDenied();
    });
    if (widget.active) _tree.load();
  }

  @override
  void didUpdateWidget(_Tree old) {
    super.didUpdateWidget(old);
    if (old.active == widget.active) return;
    if (widget.active) {
      _tree.resume();
    } else {
      _debounce?.cancel();
      _tree.pause();
    }
  }

  @override
  void dispose() {
    _tree.dispose();
    _debounce?.cancel();
    _search.dispose();
    _input.dispose();
    _focus.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _redraw() {
    if (mounted) setState(() {});
  }

  void _updated() {
    final rows = _tree.lines;
    final retained = _at == null
        ? -1
        : rows.indexWhere((r) => r.entry?.path == _at);
    if (retained >= 0) _cursor = retained;
    _cursor = _cursor.clamp(0, math.max(0, rows.length - 1));
    _redraw();
  }

  void _restore(double offset) {
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scroll.hasClients) return;
      _scroll.jumpTo(offset.clamp(0.0, _scroll.position.maxScrollExtent));
    });
  }

  void _filter() {
    if (!widget.active) return;
    if (_composing) {
      _debounce?.cancel();
      return;
    }
    final q = _search.text.trim().replaceAll('\\', '/');
    if (q == _tree.query) {
      if (q.isNotEmpty &&
          _tree.lines.isEmpty &&
          _tree.invalid == null &&
          _debounce?.isActive != true)
        _schedule();
      _redraw();
      return;
    }
    _debounce?.cancel();
    if (!filtering) {
      _savedCursor = _cursor;
      _offset = _scroll.hasClients ? _scroll.offset : 0;
    }
    _cursor = q.isEmpty ? _savedCursor : 0;
    _at = null;
    _tree.filter(q);
    _restore(q.isEmpty ? _offset : 0);
    if (q.isNotEmpty && _tree.invalid == null) _schedule();
  }

  void _schedule() {
    _debounce = Timer(const Duration(milliseconds: 160), _searchNow);
  }

  void _searchNow() {
    _debounce?.cancel();
    if (!_composing && _tree.invalid == null) _tree.load();
  }

  void _clear() {
    _search.clear();
    _input.requestFocus();
  }

  Future<void> _refresh() async {
    if (_composing) return;
    if (_debounce?.isActive == true) {
      _searchNow();
      return;
    }
    final offset = _scroll.hasClients ? _scroll.offset : 0.0;
    final query = _tree.query;
    await _tree.refresh();
    if (mounted &&
        query == _tree.query &&
        _scroll.hasClients &&
        _scroll.offset == 0)
      _restore(offset);
  }

  void _move(int index) {
    final rows = _tree.lines;
    if (index < 0 || index >= rows.length) return;
    setState(() {
      _cursor = index;
      _at = rows[index].entry?.path;
    });
    if (!_scroll.hasClients) return;
    final top = index * _track, bottom = top + _track;
    final position = _scroll.position;
    if (top < position.pixels)
      _scroll.jumpTo(top);
    else if (bottom > position.pixels + position.viewportDimension) {
      _scroll.jumpTo(
        (bottom - position.viewportDimension).clamp(
          0.0,
          position.maxScrollExtent,
        ),
      );
    }
  }

  void _activate(int index, [TreeLine? expected]) {
    if (index < 0 || index >= _tree.lines.length) return;
    final row = _tree.lines[index];
    if (expected != null && expected != row) return;
    if (!row.actionable) return;
    focus();
    _move(index);
    if (row.entry?.directory == false) {
      widget.open(row.entry!.path);
    } else {
      _tree.activate(row);
    }
  }

  void _submit({bool first = false}) {
    if (_composing) return;
    if (_debounce?.isActive == true) {
      _searchNow();
      return;
    }
    if (_tree.loading || _tree.lines.isEmpty || _tree.invalid != null) return;
    if (first && filtering && _tree.lines.first.entry?.directory == false) {
      _activate(0);
    } else {
      _move(0);
      focus();
    }
  }

  KeyEventResult _keys(FocusNode node, KeyEvent event) {
    if (event is! KeyDownEvent && event is! KeyRepeatEvent)
      return KeyEventResult.ignored;
    final key = event.logicalKey;
    if (_composing)
      return key == LogicalKeyboardKey.escape
          ? KeyEventResult.handled
          : KeyEventResult.ignored;
    if (key == LogicalKeyboardKey.escape && _search.text.isNotEmpty) {
      _clear();
      return KeyEventResult.handled;
    }
    if (_input.hasFocus) {
      if (key != LogicalKeyboardKey.arrowDown) return KeyEventResult.ignored;
      _submit();
      return KeyEventResult.handled;
    }
    final rows = _tree.lines;
    if (!_focus.hasFocus || rows.isEmpty) return KeyEventResult.ignored;
    final row = rows[_cursor];
    switch (key) {
      case LogicalKeyboardKey.arrowUp:
        _move(_cursor - 1);
      case LogicalKeyboardKey.arrowDown:
        _move(_cursor + 1);
      case LogicalKeyboardKey.home:
        _move(0);
      case LogicalKeyboardKey.end:
        _move(rows.length - 1);
      case LogicalKeyboardKey.arrowLeft:
        if (row.expanded) {
          _activate(_cursor);
        } else {
          _move(row.parent);
        }
      case LogicalKeyboardKey.arrowRight:
        if (row.entry?.directory == true && !row.expanded) {
          _activate(_cursor);
        } else if (_cursor + 1 < rows.length &&
            rows[_cursor + 1].parent == _cursor) {
          _move(_cursor + 1);
        }
      case LogicalKeyboardKey.enter || LogicalKeyboardKey.space:
        _activate(_cursor);
      default:
        return KeyEventResult.ignored;
    }
    return KeyEventResult.handled;
  }

  Widget _toolbar(RwTokens t, bool compact) {
    return Padding(
      padding: EdgeInsets.fromLTRB(compact ? 6 : 10, 9, compact ? 4 : 7, 3),
      child: Row(
        children: [
          Expanded(
            child: Container(
              padding: EdgeInsets.only(left: compact ? 8 : 11, right: 5),
              constraints: BoxConstraints(minHeight: math.max(32, t.menuRow)),
              decoration: BoxDecoration(
                borderRadius: BorderRadius.circular(99),
                border: Border.all(
                  color: _tree.invalid != null
                      ? t.danger
                      : _input.hasFocus
                      ? t.accentBright
                      : t.border2,
                ),
              ),
              child: Row(
                children: [
                  Icon(LucideIcons.search, size: 15, color: t.muted),
                  const SizedBox(width: 5),
                  Expanded(
                    child: Semantics(
                      label: '筛选文件',
                      child: RwScrollArea(
                        builder: (wheel) => TextField(
                          scrollController: wheel,
                          autofillHints: null,
                          controller: _search,
                          focusNode: _input,
                          autocorrect: false,
                          enableSuggestions: false,
                          textInputAction: TextInputAction.search,
                          onEditingComplete: () {},
                          onSubmitted: (_) => _submit(first: true),
                          cursorColor: t.accentBright,
                          style: TextStyle(
                            color: t.text,
                            fontSize: t.uiSize,
                            height: 1.45,
                          ),
                          decoration: InputDecoration.collapsed(
                            hintText: '筛选文件…',
                            hintStyle: TextStyle(
                              color: t.muted,
                              fontSize: t.uiSize,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                  if (_search.text.isNotEmpty)
                    RwIconButton(
                      icon: LucideIcons.x,
                      tooltip: '清除筛选',
                      size: 14,
                      extent: 26,
                      onPressed: _clear,
                    ),
                ],
              ),
            ),
          ),
          SizedBox(width: compact ? 2 : 4),
          RwIconButton(
            icon: LucideIcons.refreshCw,
            tooltip: '刷新',
            size: 15,
            onPressed: _tree.loading || _tree.invalid != null ? null : _refresh,
          ),
        ],
      ),
    );
  }

  Widget _line(RwTokens t, TreeLine line, int i, double width) {
    final entry = line.entry;
    final indent = math.min(
      width * .38,
      line.depth * (width <= 230 ? 10.0 : 12.0),
    );
    final path = entry?.path;
    final selected = path != null && path == widget.selected;
    final current = _focus.hasFocus && _cursor == i;
    final error = line.error == null
        ? ''
        : _failure(line.error!, directory: true);
    final name = path == null
        ? switch (line.hint) {
            TreeHint.loading => '正在读取…',
            TreeHint.retry => error.endsWith('重试') ? error : '$error，重试',
            TreeHint.more => '加载更多',
            TreeHint.partial => filtering ? '仅搜索了部分文件，请缩小范围' : '仅显示部分内容',
            _ => filtering ? '没有匹配的文件' : '空文件夹',
          }
        : fileName(path);
    final icon = path == null
        ? null
        : entry!.directory
        ? LucideIcons.chevronRight
        : _icon(path);
    final tint = icon == LucideIcons.braces
        ? t.warn
        : icon == LucideIcons.codeXml
        ? t.accentBright
        : t.muted;
    final child = Container(
      padding: EdgeInsets.only(
        left: indent + (path == null ? 10 : 4),
        right: 7,
      ),
      decoration: BoxDecoration(
        color: selected ? t.active : null,
        borderRadius: BorderRadius.circular(8),
        border: current ? Border.all(color: t.accentBright) : null,
      ),
      child: Row(
        children: [
          if (icon != null) ...[
            if (entry?.directory == true)
              _disclosure(context, line.expanded, _fileGlyph(icon, tint))
            else
              _fileGlyph(icon, tint),
            const SizedBox(width: 5),
          ],
          Expanded(
            child: Column(
              mainAxisAlignment: MainAxisAlignment.center,
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  textDirection: TextDirection.ltr,
                  style: TextStyle(
                    fontSize: path == null ? t.uiSize - 1 : t.uiSize,
                    color: path != null
                        ? t.text
                        : line.actionable
                        ? t.accentBright
                        : t.muted,
                    fontWeight: selected ? FontWeight.w500 : FontWeight.w400,
                    height: 1.35,
                  ),
                ),
                if (filtering && path != null)
                  Text(
                    fileParent(path).isEmpty ? './' : fileParent(path),
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: t.captionSize,
                      height: 1.3,
                      color: t.muted,
                    ),
                  ),
              ],
            ),
          ),
        ],
      ),
    );
    return Semantics(
      label: path ?? name,
      button: line.actionable,
      selected: path != null ? selected : null,
      expanded: entry?.directory == true ? line.expanded : null,
      focused: current,
      liveRegion: path == null,
      excludeSemantics: true,
      onTap: line.actionable ? () => _activate(i, line) : null,
      child: Tooltip(
        message: path ?? name,
        excludeFromSemantics: true,
        child: line.actionable
            ? RwAction(
                ripple: false,
                scale: false,
                onPressed: () => _activate(i, line),
                child: line.depth == 0
                    ? child
                    : Stack(
                        fit: StackFit.passthrough,
                        children: [
                          child,
                          Positioned(
                            top: 0,
                            bottom: 0,
                            left: indent + (width <= 230 ? 2 : 0),
                            child: ColoredBox(
                              color: t.border,
                              child: const SizedBox(width: 1),
                            ),
                          ),
                        ],
                      ),
              )
            : child,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final scale = MediaQuery.textScalerOf(context);
    final touch = MediaQuery.sizeOf(context).shortestSide < 490;
    _track = math.max(
      filtering ? t.menuRow + 14 : t.menuRow - 2,
      math.max(
        filtering ? (touch ? 50.0 : 46.0) : (touch ? 40.0 : 30.0),
        scale.scale(t.uiSize) * 1.35 +
            (filtering ? scale.scale(t.captionSize) * 1.3 : 0) +
            6,
      ),
    );
    return LayoutBuilder(
      builder: (context, c) {
        final compact = c.maxWidth <= 230;
        return Focus(
          canRequestFocus: false,
          onKeyEvent: _keys,
          child: Column(
            children: [
              _toolbar(t, compact),
              Expanded(
                child: Focus(
                  focusNode: _focus,
                  child: Semantics(
                    label: '${widget.label} 文件',
                    child: ExcludeFocus(
                      child: _tree.invalid != null
                          ? _Notice(_tree.invalid!)
                          : ListView.builder(
                              controller: _scroll,
                              primary: false,
                              itemExtent: _track,
                              padding: EdgeInsets.fromLTRB(
                                compact ? 4 : 6,
                                0,
                                compact ? 4 : 6,
                                8,
                              ),
                              itemCount: _tree.lines.length,
                              itemBuilder: (_, i) =>
                                  _line(t, _tree.lines[i], i, c.maxWidth),
                            ),
                    ),
                  ),
                ),
              ),
            ],
          ),
        );
      },
    );
  }
}
