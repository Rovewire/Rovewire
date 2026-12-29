part of 'conversation.dart';

typedef _Hit = ({String id, TimelineStep? step, int offset, int occurrence});

extension _Navigation on _ConversationState {
  bool _locateMessage(String? cursor, int? ordinal) {
    final turns = _data.turns;
    final i = cursor != null && cursor.isNotEmpty
        ? turns.indexWhere((t) => t.cursor == cursor)
        : (ordinal ?? 0) - 1;
    if (i < 0 || i >= turns.length) return false;
    _go(_rows.byId[turns[i].id]!);
    return true;
  }

  void _revealStep(TimelineGroup group, TimelineStep step) {
    _expanded[group.id] = true;
    _pages[group.id] = group.steps.indexOf(step) ~/ 32;
    if (step.hasDetail) _expanded[step.id] = true;
    _selectedStep = step.id;
  }

  bool _locateEvent(
    String? cursor,
    String? callId,
    String? seq,
    int? fileIndex,
  ) {
    if ((cursor ?? '').isEmpty && (callId ?? '').isEmpty && seq == null)
      return false;
    TimelineItem? target;
    TimelineStep? step;
    for (final item in _data.items) {
      if (callId != null && callId.isNotEmpty) {
        if (item is! TimelineGroup) continue;
        final value = item.steps.where((s) => s.callId == callId).firstOrNull;
        if (value != null) {
          target = item;
          step = value;
          break;
        }
      } else if (seq != null) {
        if (item is TimelineChange && item.seq == seq) {
          target = item;
          break;
        }
      } else if (item.cursor == cursor) {
        target = item;
        step = null;
        break;
      } else if (target == null && item is TimelineGroup) {
        step = item.steps.where((s) => s.cursor == cursor).firstOrNull;
        if (step != null) target = item;
      } else if (target == null &&
          item is TimelineChange &&
          item.previousCursors.contains(cursor)) {
        target = item;
      }
    }
    if (target == null) return false;
    if (step != null && target is TimelineGroup) _revealStep(target, step);
    if (target is TimelineChange) {
      _expanded[target.id] = true;
      _openFiles.remove(target.id);
      if (fileIndex != null && fileIndex >= 0) {
        _openFiles[target.id] = (revision: target.revision, index: fileIndex);
      }
    }
    _go(_rows.byId[target.id]!);
    return true;
  }

  void _openSearch(String? value) {
    if (!_searching) _previousFocus = FocusManager.instance.primaryFocus;
    _searching = true;
    if (value != null) _query.text = value;
    _query.selection = TextSelection(
      baseOffset: 0,
      extentOffset: _query.text.length,
    );
    _indexSearch(reset: true);
    update(() {});
    _showMatch();
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _searching) _findFocus.requestFocus();
    });
  }

  void _closeSearch() {
    if (!_searching) return;
    _aligning = false;
    update(() {
      _searching = false;
      _matches.clear();
      _current = -1;
    });
    final focus = _previousFocus;
    if (focus != null && focus.context != null && focus.canRequestFocus)
      focus.requestFocus();
    _previousFocus = null;
  }

  _Hit? get _hit => _current < 0 ? null : _matches[_current];
  void _indexSearch({required bool reset, bool reuseHistory = false}) {
    final previous = reset ? null : _hit;
    final previousIndex = _current;
    if (!reuseHistory) _historyHits = 0;
    _matches.length = _historyHits;
    _current = -1;
    final needle = _query.text;
    if (needle.isEmpty) return;
    final regex = RegExp(
      RegExp.escape(needle),
      caseSensitive: false,
      unicode: true,
    );
    for (
      int i = reuseHistory ? _rows.history.length : 0;
      i < _rows.length;
      i++
    ) {
      final row = _rows[i], item = row.item;
      var occurrence = 0;
      void add(String text, [TimelineStep? step]) {
        for (final match in regex.allMatches(text)) {
          _matches.add((
            id: row.id,
            step: step,
            offset: match.start,
            occurrence: occurrence++,
          ));
        }
      }

      switch (item) {
        case TimelineMessage():
          add(row.block?.text ?? item.text);
          if (row.last) {
            for (final media in item.media) {
              add(media.name);
            }
          }
        case TimelineGroup():
          for (final step in item.steps) {
            for (final part in step.searchable) {
              add(part, step);
            }
          }
        case TimelineTask():
          add(item.label);
          add(item.progress);
        case TimelineNotice():
          add(item.text);
        case TimelineChange():
          break;
      }
      if (i + 1 == _rows.history.length) _historyHits = _matches.length;
    }
    if (_matches.isEmpty) return;
    if (reuseHistory && previousIndex >= 0 && previousIndex < _historyHits) {
      _current = previousIndex;
      return;
    }
    final old = previous == null
        ? -1
        : _matches.indexWhere(
            (h) =>
                h.id == previous.id &&
                h.occurrence == previous.occurrence &&
                h.offset == previous.offset &&
                h.step?.id == previous.step?.id,
            reuseHistory ? _historyHits : 0,
          );
    _current = math.max(0, old);
  }

  // Reserve enough space to reveal the very first line, even at the top
  // scroll limit. Respect the system text scale and the reading font size.
  double get _searchClearance => math.max(
    62,
    40 +
        (MediaQuery.textScalerOf(pane).scale(pane.rw.uiSize) * 1.4)
            .ceilToDouble(),
  );

  void _showMatch() {
    final match = _hit;
    if (match == null) return;
    final index = _rows.byId[match.id];
    if (index == null) return;
    final row = _rows[index];
    if (match.step != null) _revealStep(row.item as TimelineGroup, match.step!);
    final block = row.block;
    var top = _searchClearance;
    if (block != null && block.kind == 'code') {
      final lines = '\n'
          .allMatches(
            block.text.substring(0, match.offset.clamp(0, block.text.length)),
          )
          .length;
      top -= lines * _codeSize(pane.rw) * 1.55 + (block.first ? 46 : 0);
    }
    _go(index, top: top, find: true);
  }

  // A paragraph may be taller than the viewport. Resolve the actual glyph
  // range after wrapping, without laying out any extra history for search.
  bool _alignMatch(ScrollPosition position) {
    final hit = _hit;
    final window = _window.currentContext?.findRenderObject();
    if (hit == null || window == null || _query.text.isEmpty) return false;
    final root = _mountedRows[hit.id]?.context.findRenderObject();
    if (root == null || !root.attached) return false;
    final regex = RegExp(
      RegExp.escape(_query.text),
      caseSensitive: false,
      unicode: true,
    );
    var remaining = hit.occurrence;
    double? y;
    void visit(RenderObject object) {
      if (y != null || !object.attached) return;
      if (object is RenderParagraph && object.hasSize) {
        final text = object.text.toPlainText(includeSemanticsLabels: false);
        for (final match in regex.allMatches(text)) {
          if (remaining-- > 0) continue;
          final box = object
              .getBoxesForSelection(
                TextSelection(baseOffset: match.start, extentOffset: match.end),
              )
              .firstOrNull;
          if (box == null) continue;
          final point = object.localToGlobal(
            Offset(box.left, box.top),
            ancestor: window,
          );
          if (point.isFinite) y = point.dy;
          return;
        }
      }
      object.visitChildren(visit);
    }

    visit(root);
    final top = y;
    if (top == null ||
        (top >= _searchClearance - 4 && top < position.viewportDimension - 30))
      return false;
    return _move(position.pixels + top - _searchClearance);
  }

  void _next(bool backwards) {
    if (_matches.isEmpty) return;
    _current = (_current + (backwards ? -1 : 1)) % _matches.length;
    _showMatch();
  }

  Widget _searchBar(double width) {
    final t = pane.rw;
    return Positioned(
      top: 8,
      right: math.min(16, width * .03),
      width: math.min(364, width * .94),
      child: DecoratedBox(
        decoration: BoxDecoration(
          color: t.l3,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: t.border2),
          boxShadow: [BoxShadow(color: t.hover, blurRadius: 14)],
        ),
        child: Padding(
          padding: const EdgeInsets.all(4),
          child: Row(
            children: [
              if (width > 300)
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: 6),
                  child: Icon(LucideIcons.search, size: 15, color: t.muted),
                ),
              Expanded(
                child: RwScrollArea(
                  builder: (wheel) => TextField(
                    scrollController: wheel,
                    autofillHints: null,
                    controller: _query,
                    focusNode: _findFocus,
                    style: TextStyle(
                      fontSize: t.uiSize,
                      color: t.text,
                      height: 1.4,
                    ),
                    cursorColor: t.accent,
                    decoration: InputDecoration(
                      isDense: true,
                      border: InputBorder.none,
                      hintText: '在对话中查找',
                      hintStyle: TextStyle(color: t.muted),
                      contentPadding: const EdgeInsets.symmetric(
                        vertical: 7,
                        horizontal: 5,
                      ),
                    ),
                    textInputAction: TextInputAction.search,
                    onChanged: (_) {
                      update(() => _indexSearch(reset: true));
                      _showMatch();
                    },
                    onEditingComplete: () => _next(false),
                  ),
                ),
              ),
              if (_query.text.isNotEmpty)
                Flexible(
                  flex: 0,
                  child: Semantics(
                    liveRegion: true,
                    child: Text(
                      '${_current + 1}/${_matches.length}',
                      style: TextStyle(
                        fontSize: t.captionSize,
                        color: t.secondary,
                      ),
                    ),
                  ),
                ),
              RwIconButton(
                icon: LucideIcons.chevronUp,
                tooltip: '上一处',
                extent: 28,
                onPressed: _matches.isEmpty ? null : () => _next(true),
              ),
              RwIconButton(
                icon: LucideIcons.chevronDown,
                tooltip: '下一处',
                extent: 28,
                onPressed: _matches.isEmpty ? null : () => _next(false),
              ),
              RwIconButton(
                icon: LucideIcons.x,
                tooltip: '关闭查找',
                extent: 28,
                onPressed: _closeSearch,
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _floating() {
    final t = pane.rw;
    return Align(
      alignment: Alignment.bottomCenter,
      child: Padding(
        padding: const EdgeInsets.only(bottom: 10),
        child: ValueListenableBuilder(
          valueListenable: _selection,
          builder: (context, text, _) {
            if (text.isNotEmpty)
              return RwButton(
                label: '引用选中内容',
                icon: LucideIcons.quote,
                compact: true,
                onPressed: () => config.onQuote(text),
              );
            return ValueListenableBuilder(
              valueListenable: _button,
              builder: (context, state, _) {
                if (!state.visible) return const SizedBox.shrink();
                if (state.unread)
                  return RwButton(
                    label: '有新消息',
                    icon: LucideIcons.arrowDown,
                    compact: true,
                    onPressed: _bottom,
                  );
                return DecoratedBox(
                  decoration: BoxDecoration(
                    shape: BoxShape.circle,
                    color: t.l2,
                    border: Border.all(color: t.border2),
                  ),
                  child: RwIconButton(
                    icon: LucideIcons.arrowDown,
                    tooltip: '回到底部',
                    onPressed: _bottom,
                  ),
                );
              },
            );
          },
        ),
      ),
    );
  }

  Widget _selectionMenu(BuildContext context, SelectableRegionState region) {
    final t = pane.rw,
        anchor = region.contextMenuAnchors,
        text = _selection.value;
    return TextSelectionToolbar(
      anchorAbove: anchor.primaryAnchor,
      anchorBelow: anchor.secondaryAnchor ?? anchor.primaryAnchor,
      toolbarBuilder: (context, child) => DecoratedBox(
        decoration: BoxDecoration(
          color: t.l3,
          borderRadius: BorderRadius.circular(12),
          border: Border.all(color: t.border2),
        ),
        child: child,
      ),
      children: [
        if (text.isNotEmpty)
          RwButton(
            label: '复制',
            compact: true,
            onPressed: config.onCopy != null
                ? () {
                    region.hideToolbar();
                    unawaited(_copyText(text).catchError((Object _) {}));
                  }
                : region.contextMenuButtonItems
                      .where(
                        (action) => action.type == ContextMenuButtonType.copy,
                      )
                      .firstOrNull
                      ?.onPressed,
          ),
        if (text.isNotEmpty)
          RwButton(
            label: '引用',
            compact: true,
            onPressed: () {
              region.clearSelection();
              config.onQuote(text);
            },
          ),
        RwButton(
          label: '全选',
          compact: true,
          onPressed: () => region.selectAll(SelectionChangedCause.toolbar),
        ),
      ],
    );
  }

  Widget _rail(double width, double height) {
    final turns = _data.turns;
    if (_turnRail?.turns != turns) {
      _turnRail = _TurnRail(
        key: ValueKey(_revision),
        turns: turns,
        current: _turn,
        onPick: (i) => _locateMessage(null, i + 1),
      );
    }
    final size = width < 500
        ? 16.0
        : width < 680
        ? 21.0
        : 28.0;
    return Positioned(
      right: width < 500
          ? 0
          : width < 680
          ? 2
          : 8,
      top: 12,
      bottom: 12,
      width: size,
      child: ValueListenableBuilder(
        valueListenable: _railVisible,
        builder: (context, visible, _) {
          if (!visible || turns.isEmpty) return const SizedBox.shrink();
          return Center(
            child: SizedBox(
              height: math.min(math.max(height - 24, 0), turns.length * 17.0),
              child: _turnRail,
            ),
          );
        },
      ),
    );
  }
}

class _TurnRail extends StatefulWidget {
  const _TurnRail({
    super.key,
    required this.turns,
    required this.current,
    required this.onPick,
  });
  final List<TimelineTurn> turns;
  final ValueNotifier<int> current;
  final ValueChanged<int> onPick;
  @override
  State<_TurnRail> createState() => _TurnRailState();
}

class _TurnRailState extends State<_TurnRail> {
  final scroll = RwScrollController(keepScrollOffset: false);
  int? focused;
  @override
  void initState() {
    super.initState();
    widget.current.addListener(_sync);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) _sync();
    });
  }

  void _sync() {
    if (!scroll.hasClients ||
        !scroll.position.hasContentDimensions ||
        focused != null)
      return;
    final top = widget.current.value * 17.0, p = scroll.position;
    if (top < scroll.offset || top + 17 > scroll.offset + p.viewportDimension) {
      scroll.jumpTo(
        (top - p.viewportDimension / 2).clamp(0, p.maxScrollExtent),
      );
    }
  }

  @override
  void dispose() {
    widget.current.removeListener(_sync);
    scroll.dispose();
    super.dispose();
  }

  Widget _mark(BuildContext context, int i) {
    final t = context.rw;
    final turn = widget.turns[i];
    final selected = _ActiveTurn.selected(context, i);
    return Tooltip(
      key: ValueKey(turn.id),
      message: [turn.prompt, turn.reply].where((s) => s.isNotEmpty).join('\n'),
      constraints: const BoxConstraints(maxWidth: 300),
      decoration: BoxDecoration(
        color: t.l3,
        border: Border.all(color: t.border2),
        borderRadius: BorderRadius.circular(12),
      ),
      textStyle: TextStyle(color: t.text, fontSize: t.captionSize, height: 1.5),
      child: Semantics(
        label: '第 ${i + 1} 轮 · ${turn.prompt}',
        selected: selected,
        child: Focus(
          onFocusChange: (v) {
            if (mounted) setState(() => focused = v ? i : null);
          },
          canRequestFocus: false,
          child: RwAction(
            onPressed: () => widget.onPick(i),
            ripple: false,
            scale: false,
            child: Align(
              alignment: Alignment.centerRight,
              child: FractionallySizedBox(
                widthFactor: selected
                    ? 0.8
                    : focused == i
                    ? 0.65
                    : 0.38,
                child: Container(
                  height: 2.5,
                  decoration: BoxDecoration(
                    color: selected ? t.text : t.muted.withValues(alpha: .45),
                    borderRadius: BorderRadius.circular(4),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    return ValueListenableBuilder(
      valueListenable: widget.current,
      builder: (_, current, child) =>
          _ActiveTurn(index: current, child: child!),
      child: ScrollConfiguration(
        behavior: ScrollConfiguration.of(context).copyWith(scrollbars: false),
        child: ListView.builder(
          controller: scroll,
          itemExtent: 17,
          // The marks share a narrow strip. Avoid a layer and an extra
          // screen of prebuilt actions for each jump of the reading position.
          addRepaintBoundaries: false,
          scrollCacheExtent: const ScrollCacheExtent.pixels(34),
          itemCount: widget.turns.length,
          padding: EdgeInsets.zero,
          // The delegate's context is shared by the whole sliver.
          itemBuilder: (_, i) =>
              Builder(builder: (context) => _mark(context, i)),
        ),
      ),
    );
  }
}

/// Only the two marks that change selection need a new tooltip and button.
class _ActiveTurn extends InheritedModel<int> {
  const _ActiveTurn({required this.index, required super.child});

  final int index;
  static bool selected(BuildContext context, int i) =>
      InheritedModel.inheritFrom<_ActiveTurn>(context, aspect: i)!.index == i;

  @override
  bool updateShouldNotify(_ActiveTurn oldWidget) => oldWidget.index != index;

  @override
  bool updateShouldNotifyDependent(
    _ActiveTurn oldWidget,
    Set<int> dependencies,
  ) => dependencies.contains(oldWidget.index) || dependencies.contains(index);
}
