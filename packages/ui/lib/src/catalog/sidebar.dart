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

/// Project shortcuts either stay above the list or share its scroll position.
enum CatalogPlacement { fixed, scrolling }

class CatalogShortcut {
  const CatalogShortcut({
    required this.placement,
    required this.label,
    required this.icon,
    required this.onPressed,
    this.selected = false,
  });

  final CatalogPlacement placement;
  final String label;
  final IconData icon;
  final VoidCallback? onPressed;
  final bool selected;
}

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
    this.moreSelected = false,
    this.shortcuts = const [],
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
  final bool moreSelected;
  final List<CatalogShortcut> shortcuts;
  final Json initialPreferences;

  /// An optional external grouping preference, for changes from Settings.
  final String? grouping;

  @override
  State<CatalogSidebar> createState() => CatalogSidebarState();
}

class CatalogSidebarState extends State<CatalogSidebar>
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
  // Project filters stay selected while the recent inbox shows every chat.
  CatalogFilter get _activeFilter =>
      _prefs.recent ? CatalogFilter.all : _filter;
  CatalogDevice get _activeDevice =>
      _prefs.recent ? CatalogDevice.all : _device;
  String get _activeHost => _prefs.recent ? '' : _host;
  bool get _filtered =>
      _activeFilter != CatalogFilter.all ||
      _activeHost.isNotEmpty ||
      _activeDevice != CatalogDevice.all;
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
    if (oldWidget.shortcuts != widget.shortcuts) _position();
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
          host: _activeHost,
          device: _activeDevice,
          filter: _activeFilter,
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

  /// Use the visible projection before activation can reorder recent rows.
  RwSwitchDirection? directionTo(String? fromKey, Json row) {
    if (fromKey == null || fromKey.isEmpty) return null;
    return RwSwitchDirection.between(
      _view.entries.indexWhere((entry) => entry.session?.key == fromKey),
      _view.entries.indexWhere((entry) => identical(entry.session?.row, row)),
    );
  }

  void _select(Json row) {
    if (!mounted) return;
    if (_remember()) _persist();
    widget.onSelect(row);
  }

  void _search() {
    if (widget.onSearch != null && _activeDevice == CatalogDevice.all) {
      return widget.onSearch!();
    }
    showCatalogSearch(
      context,
      data: data,
      live: _live,
      onSelect: _select,
      onAction: _action,
      device: _activeDevice,
    );
  }

  void _new([CatalogDirectory? directory, CatalogAgent? agent]) {
    if (data.requiresHostSetup) return _action('diagnostics');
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
        !widget.moreSelected &&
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
                      children: [
                        _more(),
                        if (!_prefs.recent) ...[
                          ..._shortcuts(CatalogPlacement.scrolling),
                          if (!_setup) _workspaceTools(compact),
                        ],
                        ..._notices(),
                      ],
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

    if (_activeFilter != CatalogFilter.all)
      clear(
        '${_filter.label} ${_view.count(_filter)}',
        () => _filter = CatalogFilter.all,
      );
    if (_activeDevice != CatalogDevice.all)
      clear(_device.label(data), () => _device = CatalogDevice.all);
    if (_activeHost.isNotEmpty)
      clear(data.agents[_activeHost]!.label, () => _host = '');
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
        _Notice(switch (_activeFilter) {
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

  double get _commandHeight {
    final t = context.rw;
    return math.max(
      _compact && !_short ? 44.0 : 35.0,
      t.uiSize + (_short ? 21 : 22) + t.density,
    );
  }

  Iterable<Widget> _shortcuts(CatalogPlacement placement) sync* {
    for (final item in widget.shortcuts) {
      if (item.placement != placement) continue;
      yield _Command(
        label: item.label,
        icon: item.icon,
        onTap: item.onPressed,
        height: _commandHeight,
        alignLeft: true,
        active: item.selected,
      );
    }
  }

  Widget _more() => _Command(
    label: '更多',
    icon: LucideIcons.layoutGrid,
    active: widget.moreSelected,
    alignLeft: true,
    height: _commandHeight,
    onTap: () => _action('more'),
  );

  bool get _failed => data.connected && !data.ready && !data.starting;
  bool get _setup => data.needsAgent || _failed && data.sessions.isEmpty;

  Widget _workspaceTools(bool compact) {
    final t = context.rw;
    final extent = compact ? 44.0 : 34.0;
    return Padding(
      padding: EdgeInsets.only(
        left: 9,
        right: compact ? 0 : 4,
        top: compact ? 4 : 8,
      ),
      child: Row(
        children: [
          Expanded(
            child: Text(
              '工作区管理',
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(
                fontSize: t.uiSize,
                color: t.muted,
                fontWeight: FontWeight.w500,
              ),
            ),
          ),
          Builder(
            builder: (anchor) => RwIconButton(
              icon: LucideIcons.slidersHorizontal,
              size: compact ? 18 : 16,
              extent: extent,
              color: t.muted,
              tooltip: '筛选与分组',
              selected: _filtered,
              onPressed: () => _filters(anchor),
            ),
          ),
          if (data.canAdd && !data.controllerOnly)
            _AddWorkspace(
              extent: extent,
              onPressed: data.canCreate ? () => _action('newWorkspace') : null,
            ),
        ],
      ),
    );
  }

  Widget _header(bool compact) {
    final t = context.rw;
    final height = _commandHeight;
    final setup = _setup;
    final diagnose = _failed || data.requiresHostSetup;
    final recent = !setup && _prefs.recent;
    final search = RwIconButton(
      tooltip: setup ? '刷新会话目录' : '搜索会话 (Ctrl / ⌘ K)',
      icon: setup ? LucideIcons.refreshCw : LucideIcons.search,
      size: compact ? 18 : 16,
      color: t.muted,
      extent: compact ? 44 : 34,
      onPressed: setup
          ? data.refreshing
                ? null
                : () => _action('refresh')
          : _search,
    );
    final create = Row(
      children: [
        Expanded(
          child: _Command(
            label: setup
                ? diagnose
                      ? '查看诊断'
                      : data.controllerOnly
                      ? '配对与连接'
                      : '连接 Agent'
                : '新对话',
            icon: setup
                ? diagnose
                      ? LucideIcons.activity
                      : LucideIcons.plug
                : LucideIcons.squarePen,
            height: height,
            alignLeft: true,
            onTap: setup && diagnose
                ? () => _action('diagnostics')
                : data.canCreate
                ? _new
                : null,
          ),
        ),
        if (setup && !_failed && !widget.desktop) search,
      ],
    );

    // Equal side slots keep the view switch centered in both modes.
    if (compact && !setup) {
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
            child: Row(
              children: [
                const SizedBox(width: 44),
                Expanded(
                  child: Center(
                    child: ConstrainedBox(
                      constraints: const BoxConstraints(maxWidth: 232),
                      child: _views(),
                    ),
                  ),
                ),
                if (widget.desktop) const SizedBox(width: 44) else search,
              ],
            ),
          ),
          if (!recent)
            Padding(
              padding: const EdgeInsets.symmetric(horizontal: 12),
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [create, ..._shortcuts(CatalogPlacement.fixed)],
              ),
            ),
        ],
      );
    }
    return Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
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
                            child: FittedBox(
                              fit: BoxFit.scaleDown,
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
                          ),
                        ],
                      ),
                ),
                if (!setup) search,
                if (widget.canCollapse && !compact)
                  TapRegion(
                    groupId: widget.panelGroup,
                    child: RwIconButton(
                      icon: LucideIcons.panelLeft,
                      tooltip: '收起侧栏',
                      focusNode: widget.collapseFocus,
                      size: 17,
                      extent: 34,
                      onPressed: () => _action('toggleSidebar'),
                    ),
                  ),
              ],
            ),
          ),
          if (!setup) _views(),
          if (!recent) create,
          if (!setup && !recent) ..._shortcuts(CatalogPlacement.fixed),
          if (setup) const SizedBox(height: 6),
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
    final compact = _compact;
    final height = compact && !_short ? 44.0 : 32.0;
    return LayoutBuilder(
      builder: (context, box) {
        final icons =
            !compact &&
            box.maxWidth >=
                15.2 * MediaQuery.textScalerOf(context).scale(t.uiSize);
        Widget tab(String label, IconData icon, bool isRecent) {
          final selected = recent == isRecent;
          void select() => _switchView(isRecent);
          if (!compact) {
            return _Command(
              label: label,
              icon: icons ? icon : null,
              active: selected,
              height: height,
              onTap: select,
            );
          }
          return RwAction(
            selected: selected,
            background: Colors.transparent,
            onPressed: select,
            child: SizedBox(
              height: height,
              child: Stack(
                alignment: Alignment.center,
                children: [
                  Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: t.bodySize,
                      color: selected ? t.text : t.muted,
                      fontWeight: selected ? FontWeight.w600 : FontWeight.w400,
                    ),
                  ),
                  if (selected)
                    Positioned(
                      bottom: 2,
                      child: Container(
                        width: 24,
                        height: 2,
                        decoration: BoxDecoration(
                          color: t.accentBright,
                          borderRadius: BorderRadius.circular(1),
                        ),
                      ),
                    ),
                ],
              ),
            ),
          );
        }

        return Padding(
          padding: EdgeInsets.only(bottom: compact ? 0 : 5),
          child: Focus(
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
              children: [
                Expanded(child: tab('项目', LucideIcons.folders, false)),
                Expanded(child: tab('最近对话', LucideIcons.messagesSquare, true)),
              ],
            ),
          ),
        );
      },
    );
  }

  Widget _footer(bool compact) {
    final t = context.rw;
    return Container(
      decoration: compact
          ? BoxDecoration(
              border: Border(top: BorderSide(color: t.border)),
            )
          : null,
      padding: EdgeInsets.symmetric(
        horizontal: 12,
        vertical: _short
            ? 2
            : compact
            ? 4
            : 7,
      ),
      child: Row(
        children: [
          Expanded(
            child: Builder(
              builder: (anchor) => _Command(
                label: '设置',
                icon: compact
                    ? LucideIcons.settings
                    : LucideIcons.slidersHorizontal,
                alignLeft: true,
                height: _commandHeight,
                status: data.ready
                    ? null
                    : data.starting
                    ? '正在连接'
                    : data.connected
                    ? '服务异常'
                    : '正在重连',
                onTap: compact
                    ? () => _settings(anchor)
                    : () => _action('settings'),
              ),
            ),
          ),
          if (!compact)
            Builder(
              builder: (anchor) => RwIconButton(
                icon: LucideIcons.chevronUp,
                extent: 34,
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
        border: compact
            ? null
            : Border(
                right: BorderSide(
                  color: widget.desktop && !t.highContrast ? t.l1 : t.border,
                ),
              ),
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
