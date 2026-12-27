import 'dart:math' as math;

import 'package:flutter/services.dart'
    show KeyDownEvent, KeyRepeatEvent, LogicalKeyboardKey;

import '../core/json.dart';
import '../design/color_mode.dart';
import '../design/components.dart';
import '../design/overlay.dart' show showRwOverlay, RwOverlaySurface;
import 'catalog_data.dart';
import 'projection.dart';

part 'dialogs.dart';
part 'menus.dart';
part 'rows.dart';

/// Open the same search from the title bar, the Web sidebar or Ctrl / Cmd + K.
/// Supply [live] when the catalog can change while the dialog is open.
Future<void> showCatalogSearch(
  BuildContext context, {
  required CatalogData data,
  required CatalogSelect onSelect,
  required CatalogAction onAction,
  ValueNotifier<CatalogData>? live,
  CatalogDevice device = CatalogDevice.all,
}) => _overlay(
  context,
  label: '搜索会话',
  width: 620,
  search: true,
  data: data,
  live: live,
  builder: (context, current) => _Search(
    data: current,
    device: device,
    onAction: onAction,
    onSelect: onSelect,
  ),
);

/// Launch only against a workspace offered by the selected installation.
Future<void> showCatalogCreate(
  BuildContext context, {
  required CatalogData data,
  required CatalogCreate onCreate,
  required CatalogAction onAction,
  ValueNotifier<CatalogData>? live,
  String? directoryKey,
  String? preferredHost,
}) => _overlay(
  context,
  label: '新建会话',
  width: 456,
  data: data,
  live: live,
  builder: (context, current) => _Create(
    data: current,
    onAction: onAction,
    onCreate: onCreate,
    directoryKey: directoryKey,
    preferredHost: preferredHost,
  ),
);

class CatalogSidebar extends StatefulWidget {
  const CatalogSidebar({
    super.key,
    required this.data,
    required this.selectedKey,
    required this.onSelect,
    required this.onCreate,
    required this.onAction,
    this.desktop = false,
    this.canCollapse = true,
    this.collapseFocus,
    this.panelGroup,
    this.brand,
    this.onSearch,
    this.onNew,
    this.initialPreferences = const {},
    this.grouping,
  });

  final CatalogData data;
  final String? selectedKey;
  final CatalogSelect onSelect;
  final CatalogCreate onCreate;
  final CatalogAction onAction;
  final bool desktop, canCollapse;
  final FocusNode? collapseFocus;
  final Object? panelGroup;
  final Widget? brand;
  final VoidCallback? onSearch, onNew;
  final Json initialPreferences;

  /// An optional external grouping preference, for changes from Settings.
  final String? grouping;

  @override
  State<CatalogSidebar> createState() => _CatalogSidebarState();
}

class _CatalogSidebarState extends State<CatalogSidebar>
    with SingleTickerProviderStateMixin {
  late CatalogPreferences _prefs;
  bool _changedLocally = false;
  late final _live = ValueNotifier(widget.data);
  final _scroll = RwScrollController(keepScrollOffset: false);
  final _prefix = GlobalKey();
  final _focus = <String, FocusNode>{};
  CatalogFilter _filter = CatalogFilter.all;
  CatalogDevice _device = CatalogDevice.all;
  String _host = '';
  late CatalogProjection _view;
  CatalogProjection? _alternate;
  late final _listOpacity = AnimationController(vsync: this, value: 1);
  bool? _nextRecent;
  double _from = 0;
  double _extent = 0;
  double? _restore;
  String? _reveal;
  bool _scheduled = false;
  CatalogData get data => widget.data;
  bool get _filtered =>
      _filter != CatalogFilter.all ||
      _host.isNotEmpty ||
      _device != CatalogDevice.all;
  double _before = 0;
  bool get _compact => MediaQuery.sizeOf(context).width <= 780;
  bool get _short => MediaQuery.sizeOf(context).height <= 480;

  @override
  void initState() {
    super.initState();
    _readPreferences();
    _project();
  }

  void _readPreferences() {
    _prefs = CatalogPreferences.fromJson(widget.initialPreferences);
    if (widget.grouping != null) {
      _prefs.grouping = CatalogGrouping.parse(widget.grouping);
    }
    _restore = _prefs.positions[_prefs.layout];
    _reveal = (_restore ?? 0) <= 0 ? widget.selectedKey : null;
  }

  @override
  void didUpdateWidget(CatalogSidebar oldWidget) {
    super.didUpdateWidget(oldWidget);
    // Local preferences can arrive after the first connection frame. A
    // delayed read must never undo an interaction made in the meantime.
    final initialRead =
        !_changedLocally &&
        oldWidget.initialPreferences.isEmpty &&
        widget.initialPreferences.isNotEmpty;
    if (!initialRead &&
        oldWidget.data == data &&
        oldWidget.selectedKey == widget.selectedKey &&
        oldWidget.grouping == widget.grouping)
      return;
    if (oldWidget.data != data) {
      // Modal routes belong to a sibling subtree. Notify them outside build.
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _live.value = data;
      });
    }
    if (initialRead) {
      _readPreferences();
    } else if (oldWidget.grouping != widget.grouping &&
        widget.grouping != null &&
        _prefs.grouping.id != widget.grouping) {
      _remember();
      _prefs.grouping = CatalogGrouping.parse(widget.grouping);
      _restore = _prefs.positions[_prefs.layout] ?? 0;
    }
    if (oldWidget.data.peerId != data.peerId) {
      _device = CatalogDevice.all;
      if (oldWidget.data.agents[_host]?.remote == true) _host = '';
    }
    if (!data.agents.containsKey(_host)) _host = '';
    if (!initialRead && widget.selectedKey != oldWidget.selectedKey) {
      _reveal = widget.selectedKey;
      _restore = null;
    }
    _project(preserve: true);
  }

  @override
  void dispose() {
    _listOpacity.dispose();
    _scroll.dispose();
    _live.dispose();
    super.dispose();
  }

  void _action(String action, [Json payload = const {}]) {
    if (mounted) widget.onAction(action, payload);
  }

  void _persist() {
    _changedLocally = true;
    _action(
      'sidebarPreferences',
      _prefs.toJson(data.agents.length == 1 ? data.sessions.length : 0),
    );
  }

  bool _remember() {
    if (!_filtered && _scroll.hasClients && _extent > 0 && _restore == null) {
      final next = math.max(0, _scroll.offset - _before) / _extent;
      if ((_prefs.positions[_prefs.layout] ?? 0) == next) return false;
      _prefs.positions[_prefs.layout] = next;
      return true;
    }
    return false;
  }

  void _project({bool preserve = false, bool swap = false}) {
    // Only a view toggle with identical data, filters and folds can reuse
    // the previous order. No offstage viewport or second scroll owner.
    final next =
        (swap ? _alternate : null) ??
        CatalogProjection(
          data,
          grouping: _prefs.grouping,
          recent: _prefs.recent,
          folds: _prefs.folds,
          host: _host,
          device: _device,
          filter: _filter,
          revealKey: _reveal,
        );
    _prefs.folds.removeAll(next.revealed);
    if (preserve &&
        _restore == null &&
        _reveal == null &&
        _scroll.hasClients &&
        _extent > 0) {
      final offset = (_scroll.offset - _before) / _extent;
      final first = offset.floor();
      if (first > 0 && first < _view.entries.length) {
        final id = _view.entries[first].id;
        final index = next.indices[id];
        if (index != null) _restore = index + offset - first;
      }
    }
    _alternate = swap ? _view : null;
    _view = next;
    _position();
  }

  void _position() {
    if (_scheduled) return;
    _scheduled = true;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _scheduled = false;
      if (mounted) _before = _prefix.currentContext?.size?.height ?? 0;
      if (!mounted || !_scroll.hasClients || _view.entries.isEmpty) return;
      final position = _scroll.position;
      final desired = _restore;
      if (desired != null) {
        final offset = desired > 0 ? _before + desired * _extent : 0.0;
        if (offset <= position.maxScrollExtent || _view.pages.isEmpty)
          _restore = null;
        final target = offset.clamp(0.0, position.maxScrollExtent);
        if ((position.pixels - target).abs() > .5) _scroll.jumpTo(target);
      }
      if (_reveal != null) {
        final index = _view.entries.indexWhere(
          (e) => e.session?.key == _reveal,
        );
        if (index >= 0) {
          _reveal = null;
          _showIndex(index);
        }
      }
    });
  }

  void _showIndex(int index) {
    if (!_scroll.hasClients) return;
    final position = _scroll.position;
    final top = _before + index * _extent;
    if (top < position.pixels ||
        top + _extent > position.pixels + position.viewportDimension) {
      final target = top - (position.viewportDimension - _extent) / 2;
      _scroll.jumpTo(target.clamp(0.0, position.maxScrollExtent));
    }
  }

  void _change(VoidCallback apply, {bool layout = false, bool swap = false}) {
    final grouping = _prefs.grouping;
    _remember();
    setState(() {
      if (!swap && _nextRecent != null) {
        _listOpacity.value = 1;
        _nextRecent = null;
      }
      apply();
      _restore = _filtered ? 0 : _prefs.positions[_prefs.layout] ?? 0;
      if (layout) _reveal = null;
      _project(swap: swap);
    });
    if (grouping != _prefs.grouping) {
      _action('sidebarGrouping', {'grouping': _prefs.grouping.id});
    }
    if (layout) _persist();
  }

  void _toggle(CatalogGroup group) {
    if (group.sessions.isEmpty) return;
    setState(() {
      if (!_prefs.folds.remove(group.id)) _prefs.folds.add(group.id);
      _project(preserve: true);
    });
    _persist();
  }

  void _select(Json row) {
    if (!mounted) return;
    if (_remember()) _persist();
    widget.onSelect(row);
  }

  void _search() {
    if (widget.onSearch != null && _device == CatalogDevice.all) {
      return widget.onSearch!();
    }
    showCatalogSearch(
      context,
      data: data,
      live: _live,
      onSelect: _select,
      onAction: _action,
      device: _device,
    );
  }

  void _new([CatalogDirectory? directory, CatalogAgent? agent]) {
    if (data.needsAgent) return _action('connections');
    if (!data.canCreate) return;
    if (directory == null && widget.onNew != null) return widget.onNew!();
    if (directory != null && agent != null) {
      final id = directory.target(agent);
      if (id != null) widget.onCreate(agent.host, id);
      return;
    }
    showCatalogCreate(
      context,
      data: data,
      live: _live,
      directoryKey: directory?.key,
      preferredHost: _host.isEmpty ? null : _host,
      onCreate: (host, id) {
        if (mounted) widget.onCreate(host, id);
      },
      onAction: _action,
    );
  }

  bool _canLaunch(CatalogGroup group) {
    final dir = group.directory;
    if (!data.canCreate || dir == null || dir.general) return false;
    if (group.agent != null) return dir.target(group.agent!) != null;
    return data.agents.values.any(
      (a) => (_host.isEmpty || _host == a.host) && dir.target(a) != null,
    );
  }

  void _keyFocus(int from, LogicalKeyboardKey key) {
    final entries = _view.entries;
    int index = key == LogicalKeyboardKey.home
        ? 0
        : key == LogicalKeyboardKey.end
        ? entries.length - 1
        : from + (key == LogicalKeyboardKey.arrowUp ? -1 : 1);
    final step =
        key == LogicalKeyboardKey.arrowUp || key == LogicalKeyboardKey.end
        ? -1
        : 1;
    while (index >= 0 && index < entries.length) {
      final e = entries[index];
      if (e.session?.enabled == true ||
          e.group != null &&
              (e.group!.sessions.isNotEmpty || _canLaunch(e.group!))) {
        final target = e.id;
        _showIndex(index);
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted) _focus[target]?.requestFocus();
        });
        return;
      }
      index += step;
    }
  }

  Widget _entry(BuildContext context, int index, bool compact) {
    final entry = _view.entries[index];
    final group = entry.group, session = entry.session;
    final selected =
        session != null &&
        session.key.isNotEmpty &&
        session.key == widget.selectedKey;
    final canLaunch = group != null && _canLaunch(group);
    return _TreeRow(
      key: ValueKey(entry.id),
      entry: entry,
      recent: _prefs.recent,
      compact: compact,
      selected: selected,
      focus: _focus,
      move: (key) => _keyFocus(index, key),
      onPressed: session != null
          ? session.enabled
                ? () => _select(session.row)
                : null
          : group!.sessions.isNotEmpty
          ? () => _toggle(group)
          : canLaunch
          ? () => _new(group.directory, group.agent)
          : null,
      onMenu: (anchor) => _actions(anchor, entry),
      onCreate: canLaunch ? () => _new(group.directory, group.agent) : null,
    );
  }

  Widget _list(bool compact) {
    final t = context.rw;
    final scale = MediaQuery.textScalerOf(context);
    final row = math.max(
      _short
          ? 34.0
          : compact
          ? 43.0
          : t.menuRow,
      scale.scale(t.uiSize) + (_short ? 20 : 22) + t.density,
    );
    final height = _prefs.recent
        ? math.max(
            58.0,
            1.4 * (scale.scale(t.uiSize) + scale.scale(t.captionSize)) +
                27 +
                t.density,
          )
        : row;
    if (_extent != height &&
        _extent > 0 &&
        _scroll.hasClients &&
        _scroll.offset > 0) {
      _restore ??= math.max(0, _scroll.offset - _before) / _extent;
      _position();
    }
    _extent = height;
    return NotificationListener<ScrollNotification>(
      onNotification: (n) {
        if (n.depth != 0) return false;
        if (n is UserScrollNotification ||
            n is ScrollStartNotification && n.dragDetails != null) {
          _restore = null;
          _reveal = null;
        }
        if (n is ScrollEndNotification && _remember()) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (mounted) _persist();
          });
        }
        return false;
      },
      child: Scrollbar(
        controller: _scroll,
        child: CustomScrollView(
          controller: _scroll,
          scrollBehavior: ScrollConfiguration.of(
            context,
          ).copyWith(scrollbars: false),
          primary: false,
          slivers: [
            SliverPadding(
              padding: const EdgeInsets.only(left: 12, right: 8),
              sliver: SliverMainAxisGroup(
                slivers: [
                  SliverToBoxAdapter(
                    child: Column(
                      key: _prefix,
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: _notices(),
                    ),
                  ),
                  SliverFixedExtentList.builder(
                    itemExtent: height,
                    itemCount: _view.entries.length,
                    findChildIndexCallback: (key) => key is ValueKey<String>
                        ? _view.indices[key.value]
                        : null,
                    itemBuilder: (context, index) =>
                        _entry(context, index, compact),
                  ),
                  SliverList.builder(
                    itemCount: _view.pages.length,
                    itemBuilder: (context, i) => _Page(
                      agent: _view.pages[i],
                      data: data,
                      onAction: _action,
                    ),
                  ),
                  const SliverToBoxAdapter(child: SizedBox(height: 12)),
                ],
              ),
            ),
          ],
        ),
      ),
    );
  }

  List<Widget> _notices() {
    final notices = <Widget>[];
    void clear(String name, VoidCallback callback) {
      notices.add(
        Align(
          alignment: Alignment.centerLeft,
          child: _Command(
            label: name,
            tooltip: '清除 $name 筛选',
            trailing: LucideIcons.x,
            active: true,
            onTap: () => _change(callback),
          ),
        ),
      );
    }

    if (_device != CatalogDevice.all)
      clear(_device.label(data), () => _device = CatalogDevice.all);
    if (_host.isNotEmpty) clear(data.agents[_host]!.label, () => _host = '');
    final unavailable = data.agents.values
        .where((a) => !a.connected && !a.failed)
        .map((a) => a.label);
    if (data.ready && unavailable.isNotEmpty)
      notices.add(_Notice('${unavailable.toSet().join('、')} 离线'));
    if (data.notice.isNotEmpty) {
      notices.add(
        _Notice(
          data.notice,
          action: data.error || !data.connected
              ? '重试'
              : !data.ready && !data.starting
              ? '连接与诊断'
              : null,
          onTap: () => _action(
            data.error || !data.connected ? 'refresh' : 'diagnostics',
          ),
        ),
      );
    } else if (_view.entries.isEmpty) {
      notices.add(
        _Notice(switch (_filter) {
          CatalogFilter.awaiting => '暂无待处理会话',
          CatalogFilter.running => '当前没有运行中的对话',
          CatalogFilter.all =>
            !_filtered && data.directories.isEmpty && data.managed
                ? '选择工作目录后，会话会显示在这里。'
                : '暂无会话',
        }),
      );
    }
    return notices;
  }

  Widget _header(bool compact) {
    final t = context.rw;
    final height = math.max(
      _short
          ? 35.0
          : compact
          ? 43.0
          : 35.0,
      t.uiSize + (_short ? 21 : 22) + t.density,
    );
    final failed = data.connected && !data.ready && !data.starting;
    final setup = data.needsAgent || failed && data.sessions.isEmpty;
    final filter = Builder(
      builder: (anchor) => RwIconButton(
        icon: LucideIcons.listFilter,
        size: 18,
        extent: compact ? 40 : 30,
        tooltip: '筛选与分组',
        selected: _filtered,
        onPressed: () => _filters(anchor),
      ),
    );
    final create = _Command(
      label: setup
          ? failed
                ? '查看诊断'
                : '连接 Agent'
          : '新建会话',
      icon: setup
          ? failed
                ? LucideIcons.activity
                : LucideIcons.plug
          : LucideIcons.plus,
      height: height,
      active: true,
      onTap: setup && failed
          ? () => _action('diagnostics')
          : data.canCreate
          ? _new
          : null,
    );
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (!widget.desktop)
            SizedBox(
              height: _short
                  ? 42
                  : compact
                  ? 56
                  : 52,
              child: Row(
                children: [
                  Expanded(
                    child:
                        widget.brand ??
                        Row(
                          children: [
                            const SizedBox(width: 8),
                            RovewireMark(width: 24, color: t.text),
                            const SizedBox(width: 5),
                            Flexible(
                              child: Text(
                                'Rovewire',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                                style: TextStyle(
                                  color: t.text,
                                  fontWeight: FontWeight.w600,
                                  fontSize: 19,
                                ),
                              ),
                            ),
                          ],
                        ),
                  ),
                  if (!setup) filter,
                  if (widget.canCollapse && !compact)
                    TapRegion(
                      groupId: widget.panelGroup,
                      child: RwIconButton(
                        icon: LucideIcons.panelLeft,
                        tooltip: '收起侧栏',
                        focusNode: widget.collapseFocus,
                        size: 20,
                        extent: 30,
                        onPressed: () => _action('toggleSidebar'),
                      ),
                    ),
                ],
              ),
            )
          else
            const SizedBox(height: 11),
          Row(
            children: [
              Expanded(child: create),
              if (widget.desktop && !setup) ...[
                const SizedBox(width: 8),
                filter,
              ],
              if (!widget.desktop && !(setup && failed)) ...[
                const SizedBox(width: 6),
                RwIconButton(
                  tooltip: setup ? '刷新会话目录' : '搜索会话 (Ctrl / ⌘ K)',
                  icon: setup ? LucideIcons.refreshCw : LucideIcons.search,
                  size: 18,
                  extent: height,
                  onPressed: setup
                      ? data.refreshing
                            ? null
                            : () => _action('refresh')
                      : _search,
                ),
              ],
            ],
          ),
          if (!setup)
            Padding(
              padding: EdgeInsets.only(top: _short ? 4 : 13, bottom: 7),
              child: _views(),
            ),
        ],
      ),
    );
  }

  void _switchView(bool recent) {
    if ((_nextRecent ?? _prefs.recent) == recent) return;
    final t = context.rw;
    final instant = t.reducedMotion || MediaQuery.disableAnimationsOf(context);
    if (recent == _prefs.recent) {
      setState(() => _nextRecent = null);
      _listOpacity.animateTo(
        1,
        duration: instant ? Duration.zero : t.fast,
        curve: RwTokens.quickCurve,
      );
      return;
    }
    void commit() {
      if (!mounted) return;
      _change(
        () {
          _prefs.recent = recent;
          _nextRecent = null;
          _from = recent ? 12 : -12;
        },
        layout: true,
        swap: true,
      );
      _listOpacity.animateTo(
        1,
        duration: instant ? Duration.zero : t.panel * .68,
        curve: RwTokens.quickCurve,
      );
    }

    if (instant) {
      _listOpacity.value = 1;
      commit();
      return;
    }
    setState(() {
      _nextRecent = recent;
      _from = recent ? -8 : 8;
    });
    _listOpacity
        .animateTo(0, duration: t.panel * .32, curve: Curves.easeIn)
        .then<void>((_) {
          if (mounted && _nextRecent == recent) commit();
        });
  }

  Widget _changingList(bool compact) => ClipRect(
    child: AnimatedBuilder(
      animation: _listOpacity,
      child: IgnorePointer(
        ignoring: _nextRecent != null,
        child: RepaintBoundary(child: _list(compact)),
      ),
      builder: (_, child) => Transform.translate(
        offset: Offset(_from * (1 - _listOpacity.value), 0),
        child: Opacity(opacity: _listOpacity.value, child: child),
      ),
    ),
  );

  Widget _views() {
    final t = context.rw;
    final recent = _nextRecent ?? _prefs.recent;

    return LayoutBuilder(
      builder: (context, box) {
        final available =
            box.maxWidth *
            14 /
            MediaQuery.textScalerOf(context).scale(t.uiSize);
        final roomy = available > (data.canAdd ? 390 : 286);
        final labelled = available >= 312;
        return Wrap(
          alignment: WrapAlignment.spaceBetween,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Focus(
              canRequestFocus: false,
              onKeyEvent: (node, event) {
                if (event is! KeyDownEvent) return KeyEventResult.ignored;
                final key = event.logicalKey;
                if (key == LogicalKeyboardKey.arrowLeft ||
                    key == LogicalKeyboardKey.home) {
                  _switchView(false);
                } else if (key == LogicalKeyboardKey.arrowRight ||
                    key == LogicalKeyboardKey.end) {
                  _switchView(true);
                } else {
                  return KeyEventResult.ignored;
                }
                return KeyEventResult.handled;
              },
              child: Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Flexible(
                    child: _Command(
                      label: '工作区',
                      active: !recent,
                      onTap: () => _switchView(false),
                    ),
                  ),
                  const SizedBox(width: 3),
                  Flexible(
                    child: _Command(
                      label: '最近会话',
                      active: recent,
                      onTap: () => _switchView(true),
                    ),
                  ),
                  if (data.canAdd) ...[
                    const SizedBox(width: 3),
                    _AddWorkspace(
                      labelled: labelled,
                      onPressed: data.canCreate
                          ? () => _action('newWorkspace')
                          : null,
                    ),
                  ],
                ],
              ),
            ),
            if (_filter != CatalogFilter.all)
              _Command(
                label: '${_filter.label} ${_view.count(_filter)}',
                tooltip: '清除${_filter.label}筛选',
                trailing: LucideIcons.x,
                active: true,
                onTap: () => _change(() => _filter = CatalogFilter.all),
              )
            else
              Row(
                mainAxisSize: MainAxisSize.min,
                children: [
                  for (final f in [
                    CatalogFilter.awaiting,
                    CatalogFilter.running,
                  ])
                    if (_view.count(f) > 0)
                      Flexible(
                        child: Tooltip(
                          message: '${f.label} ${_view.count(f)}',
                          child: RwAction(
                            ripple: false,
                            foreground: t.secondary,
                            onPressed: () => _change(() => _filter = f),
                            child: Container(
                              constraints: const BoxConstraints(minHeight: 28),
                              padding: const EdgeInsets.symmetric(
                                horizontal: 5,
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  _Dot(
                                    f == CatalogFilter.awaiting
                                        ? t.warn
                                        : t.accentBright,
                                  ),
                                  const SizedBox(width: 4),
                                  Flexible(
                                    child: Text(
                                      '${roomy ? f.label + " " : ""}${_view.count(f)}',
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(fontSize: t.captionSize),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ),
                ],
              ),
          ],
        );
      },
    );
  }

  Widget _footer(bool compact) {
    final t = context.rw;
    return Padding(
      padding: EdgeInsets.symmetric(horizontal: 12, vertical: _short ? 2 : 7),
      child: Row(
        children: [
          Expanded(
            child: _Command(
              label: '设置',
              icon: LucideIcons.slidersHorizontal,
              alignLeft: true,
              height: _short
                  ? math.max(34, t.uiSize + 20 + t.density)
                  : compact
                  ? 43
                  : math.max(34, t.uiSize + 22 + t.density),
              onTap: () => _action('settings'),
            ),
          ),
          if (!data.connected || !data.ready)
            Flexible(
              child: Text(
                data.starting
                    ? '正在连接'
                    : !data.connected
                    ? '正在重连'
                    : '服务异常',
                overflow: TextOverflow.ellipsis,
                style: TextStyle(color: t.muted, fontSize: t.captionSize),
              ),
            ),
          Builder(
            builder: (anchor) => RwIconButton(
              icon: LucideIcons.chevronUp,
              extent: compact && !_short ? 40 : 34,
              tooltip: '快捷设置',
              onPressed: () => _settings(anchor),
            ),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final compact = _compact;
    return Container(
      decoration: BoxDecoration(
        color: t.l1,
        border: compact ? null : Border(right: BorderSide(color: t.border)),
      ),
      child: SafeArea(
        child: DefaultTextStyle(
          style: TextStyle(
            fontFamily: t.font,
            fontFamilyFallback: RwTokens.fallback,
            fontSize: t.uiSize,
            color: t.text,
            height: 1.35,
          ),
          child: LayoutBuilder(
            builder: (context, box) => Column(
              children: [
                ConstrainedBox(
                  constraints: BoxConstraints(maxHeight: box.maxHeight * .55),
                  child: RwScrollView(child: _header(compact)),
                ),
                Expanded(child: _changingList(compact)),
                _footer(compact),
              ],
            ),
          ),
        ),
      ),
    );
  }
}
