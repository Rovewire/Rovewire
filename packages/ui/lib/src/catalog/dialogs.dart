part of 'sidebar.dart';

class _QueryField extends StatelessWidget {
  const _QueryField({
    required this.controller,
    required this.hint,
    required this.focus,
    required this.onClose,
    required this.onSubmit,
    required this.onMove,
  });
  final TextEditingController controller;
  final FocusNode focus;
  final String hint;
  final VoidCallback onClose, onSubmit;
  final ValueChanged<int> onMove;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    bool composing() =>
        controller.value.composing.isValid &&
        !controller.value.composing.isCollapsed;
    return DecoratedBox(
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: t.accentBright)),
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(18, 10, 12, 10),
        child: Row(
          children: [
            Icon(LucideIcons.search, size: 18, color: t.muted),
            const SizedBox(width: 12),
            Expanded(
              child: Focus(
                canRequestFocus: false,
                onKeyEvent: (node, event) {
                  if (event is! KeyDownEvent && event is! KeyRepeatEvent ||
                      composing())
                    return KeyEventResult.ignored;
                  final key = event.logicalKey;
                  if (key == LogicalKeyboardKey.enter ||
                      key == LogicalKeyboardKey.numpadEnter) {
                    if (event is KeyDownEvent) onSubmit();
                    return KeyEventResult.handled;
                  }
                  if (key == LogicalKeyboardKey.arrowDown ||
                      key == LogicalKeyboardKey.arrowUp) {
                    onMove(key == LogicalKeyboardKey.arrowDown ? 1 : -1);
                    return KeyEventResult.handled;
                  }
                  return KeyEventResult.ignored;
                },
                child: RwScrollArea(
                  builder: (wheel) => TextField(
                    scrollController: wheel,
                    autofillHints: null,
                    autofocus: true,
                    focusNode: focus,
                    controller: controller,
                    style: DefaultTextStyle.of(context).style.copyWith(
                      fontSize: math.max(16, t.uiSize),
                      height: 1.35,
                    ),
                    decoration: InputDecoration(
                      hintText: hint,
                      hintStyle: TextStyle(color: t.muted),
                      isCollapsed: true,
                      border: InputBorder.none,
                      filled: false,
                    ),
                    textInputAction: TextInputAction.search,
                    cursorColor: t.accentBright,
                    // Keep the composing range intact until onSubmitted checks it.
                    onEditingComplete: () {},
                    onSubmitted: (_) {
                      if (!composing()) onSubmit();
                    },
                  ),
                ),
              ),
            ),
            if (controller.text.isNotEmpty)
              _Command(
                label: '清空',
                onTap: () {
                  controller.clear();
                  focus.requestFocus();
                },
              ),
            RwIconButton(
              icon: LucideIcons.x,
              extent: 36,
              tooltip: '关闭搜索',
              onPressed: onClose,
            ),
          ],
        ),
      ),
    );
  }
}

class _Search extends StatefulWidget {
  const _Search({
    required this.data,
    required this.onSelect,
    required this.onAction,
    required this.device,
  });
  final CatalogData data;
  final CatalogSelect onSelect;
  final CatalogAction onAction;
  final CatalogDevice device;

  @override
  State<_Search> createState() => _SearchState();
}

class _SearchState extends State<_Search> {
  final _input = TextEditingController();
  final _focus = FocusNode();
  final _scroll = RwScrollController();
  late CatalogProjection _results;
  String _query = '';
  int _index = -1;
  double _height = 40;

  @override
  void initState() {
    super.initState();
    _refresh();
    _input.addListener(_update);
  }

  @override
  void didUpdateWidget(_Search oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.data != oldWidget.data || widget.device != oldWidget.device)
      _refresh();
  }

  @override
  void dispose() {
    _input.dispose();
    _focus.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _update() {
    final value = _input.value;
    if (value.composing.isValid && !value.composing.isCollapsed ||
        _query == value.text)
      return;
    setState(() {
      _query = value.text;
      _index = -1;
      _refresh();
    });
    if (_scroll.hasClients) _scroll.jumpTo(0);
  }

  void _refresh() {
    final previous = _index < 0 ? null : _results.entries[_index].id;
    _results = CatalogProjection(
      widget.data,
      query: _query,
      device: widget.device,
    );
    _index = _results.indices[previous] ?? -1;
    if (_index < 0 || _results.entries[_index].session?.enabled != true) {
      _index = _results.entries.indexWhere((v) => v.session?.enabled == true);
    }
  }

  void _move(int direction) {
    for (
      var i = _index + direction;
      i >= 0 && i < _results.entries.length;
      i += direction
    ) {
      if (_results.entries[i].session?.enabled != true) continue;
      setState(() => _index = i);
      if (_scroll.hasClients) {
        final p = _scroll.position;
        final top = i * _height;
        final bottom = top + _height;
        if (top < p.pixels || bottom > p.pixels + p.viewportDimension) {
          _scroll.jumpTo(
            (top < p.pixels ? top : bottom - p.viewportDimension).clamp(
              0.0,
              p.maxScrollExtent,
            ),
          );
        }
      }
      break;
    }
  }

  void _choose(int index) {
    if (index < 0 ||
        index >= _results.entries.length ||
        ModalRoute.of(context)?.isCurrent != true)
      return;
    final s = _results.entries[index].session;
    if (s == null || !s.enabled) return;
    Navigator.of(context).pop();
    widget.onSelect(s.row);
  }

  Widget _result(BuildContext context, int i) {
    final entry = _results.entries[i], group = entry.group;
    final t = context.rw;
    if (group != null) {
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 10),
        child: Row(
          children: [
            Icon(LucideIcons.folder, size: 15, color: t.muted),
            const SizedBox(width: 7),
            Expanded(
              child: Text(
                group.directory!.label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: t.muted,
                  fontSize: t.uiSize,
                  fontWeight: FontWeight.w500,
                ),
              ),
            ),
          ],
        ),
      );
    }
    final s = entry.session!;
    return RwAction(
      key: ValueKey(entry.id),
      selected: i == _index,
      scale: false,
      onPressed: s.enabled ? () => _choose(i) : null,
      child: _SessionContent(session: s, search: true, selected: i == _index),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    _height = math.max(
      40,
      MediaQuery.textScalerOf(context).scale(t.uiSize) * 1.4 + 12,
    );
    final count = _results.all;
    final data = widget.data;
    final empty = _query.trim().isEmpty;
    final summary = switch (data) {
      CatalogData(connected: false) => '连接中断，已加载的会话暂时无法打开',
      CatalogData(error: true) => '目录刷新失败，结果可能不完整',
      CatalogData(loading: true) => '正在加载会话目录…',
      _ when count == 0 => empty ? '暂无会话' : '没有匹配的会话',
      _ => '${empty ? "全部工作区 · 已加载" : "已加载的会话中匹配"} $count 个会话',
    };
    final message = widget.device == CatalogDevice.all
        ? summary
        : '${widget.device.label(data)} · $summary';
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        _QueryField(
          controller: _input,
          focus: _focus,
          hint: '搜索会话、目录或 Agent',
          onClose: () => Navigator.of(context).pop(),
          onMove: _move,
          onSubmit: () => _choose(_index),
        ),
        Padding(
          padding: const EdgeInsets.fromLTRB(18, 14, 18, 6),
          child: Semantics(
            liveRegion: true,
            child: Text(
              message,
              style: TextStyle(color: t.muted, fontSize: t.captionSize),
            ),
          ),
        ),
        Flexible(
          child: CustomScrollView(
            controller: _scroll,
            shrinkWrap: true,
            primary: false,
            slivers: [
              SliverPadding(
                padding: const EdgeInsets.symmetric(horizontal: 8),
                sliver: SliverFixedExtentList.builder(
                  itemExtent: _height,
                  itemCount: _results.entries.length,
                  itemBuilder: _result,
                ),
              ),
              if (widget.data.error)
                SliverToBoxAdapter(
                  child: _Command(
                    label: '重新加载目录',
                    onTap: widget.data.refreshing
                        ? null
                        : () => widget.onAction('refresh', {}),
                  ),
                ),
              SliverList.builder(
                itemCount: _results.pages.length,
                itemBuilder: (context, i) => _Page(
                  data: widget.data,
                  agent: _results.pages[i],
                  onAction: widget.onAction,
                ),
              ),
              const SliverToBoxAdapter(child: SizedBox(height: 12)),
            ],
          ),
        ),
      ],
    );
  }
}

class _Create extends StatefulWidget {
  const _Create({
    required this.data,
    required this.onCreate,
    required this.onAction,
    this.directoryKey,
    this.preferredHost,
  });
  final CatalogData data;
  final CatalogCreate onCreate;
  final CatalogAction onAction;
  final String? directoryKey, preferredHost;

  @override
  State<_Create> createState() => _CreateState();
}

class _CreateState extends State<_Create> {
  final _input = TextEditingController();
  final _focus = FocusNode();
  final _scroll = RwScrollController();
  bool _picking = false;
  String? _chosen;
  String _query = '';
  int _highlight = 0;
  double _extent = 40;
  CatalogData get data => widget.data;
  CatalogDirectory? get directory =>
      data.directories.where((d) => d.key == _chosen).firstOrNull;

  @override
  void initState() {
    super.initState();
    _chosen =
        widget.directoryKey ??
        data.sessions
            .where((s) => s.key == data.activeKey && !s.directory.general)
            .firstOrNull
            ?.directory
            .key ??
        data.directories.firstOrNull?.key;
    _input.addListener(() {
      final value = _input.value;
      if (value.composing.isValid && !value.composing.isCollapsed ||
          _query == value.text)
        return;
      setState(() {
        _query = value.text;
        _highlight = 0;
      });
      if (_scroll.hasClients) _scroll.jumpTo(0);
    });
  }

  @override
  void dispose() {
    _input.dispose();
    _focus.dispose();
    _scroll.dispose();
    super.dispose();
  }

  void _pick(CatalogDirectory? dir) {
    setState(() {
      _picking = false;
      if (dir != null) _chosen = dir.key;
    });
  }

  void _route(String name) {
    Navigator.of(context).pop();
    widget.onAction(name, {});
  }

  List<Widget> _manage() => [
    if (data.canAdd)
      _Option(
        '添加工作区',
        data.canCreate ? () => widget.onAction('addWorkspace', {}) : null,
        icon: LucideIcons.plus,
      ),
    if (data.canImport)
      _Option(
        '导入历史会话',
        data.canCreate ? () => widget.onAction('importHistory', {}) : null,
        icon: LucideIcons.history,
      ),
  ];

  Widget _picker() {
    final t = context.rw;
    _extent = math.max(
      40,
      MediaQuery.textScalerOf(context).scale(t.uiSize) * 1.4 + 14,
    );
    final query = _query.trim().toLowerCase();
    final dirs = data.directories
        .where((d) => '${d.label}\n${d.path}'.toLowerCase().contains(query))
        .toList();
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        _QueryField(
          controller: _input,
          focus: _focus,
          hint: '搜索工作区',
          onClose: () => _pick(null),
          onSubmit: () {
            if (_highlight < dirs.length) _pick(dirs[_highlight]);
          },
          onMove: (step) {
            if (dirs.isEmpty) return;
            setState(
              () => _highlight = (_highlight + step).clamp(0, dirs.length - 1),
            );
            if (_scroll.hasClients) {
              final p = _scroll.position;
              final top = _highlight * _extent;
              if (top < p.pixels ||
                  top + _extent > p.pixels + p.viewportDimension) {
                _scroll.jumpTo(
                  (top < p.pixels ? top : top + _extent - p.viewportDimension)
                      .clamp(0.0, p.maxScrollExtent),
                );
              }
            }
          },
        ),
        Flexible(
          child: ListView.builder(
            controller: _scroll,
            shrinkWrap: true,
            itemExtent: _extent,
            padding: const EdgeInsets.all(8),
            itemCount: dirs.length,
            itemBuilder: (context, i) {
              final dir = dirs[i];
              return Tooltip(
                message: dir.path.isEmpty ? dir.label : dir.path,
                child: RwAction(
                  onPressed: () => _pick(dir),
                  ripple: false,
                  selected: _highlight == i,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 10),
                    child: Row(
                      children: [
                        const Icon(LucideIcons.folder, size: 16),
                        const SizedBox(width: 8),
                        Expanded(
                          child: Text(
                            dir.label,
                            maxLines: 1,
                            overflow: TextOverflow.ellipsis,
                          ),
                        ),
                        if (_chosen == dir.key)
                          Icon(
                            LucideIcons.check,
                            size: 16,
                            color: t.accentBright,
                          ),
                      ],
                    ),
                  ),
                ),
              );
            },
          ),
        ),
        if (dirs.isEmpty) const _Notice('没有匹配的工作区'),
        if (data.canAdd || data.canImport)
          Padding(
            padding: const EdgeInsets.all(8),
            child: Column(mainAxisSize: MainAxisSize.min, children: _manage()),
          ),
      ],
    );
  }

  Widget _launch(CatalogAgent agent, CatalogDirectory dir) {
    final t = context.rw;
    final id = dir.target(agent);
    final reason = dir.reason(agent);
    final hint = reason.isNotEmpty ? reason : agent.model;
    final duplicate = data.agents.values.any(
      (a) => a != agent && a.label == agent.label,
    );
    return RwAction(
      ripple: false,
      onPressed: !data.canCreate || id == null
          ? null
          : () {
              if (ModalRoute.of(context)?.isCurrent != true ||
                  directory?.target(agent) != id)
                return;
              Navigator.of(context).pop();
              widget.onCreate(agent.host, id);
            },
      child: Container(
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 7),
        constraints: const BoxConstraints(minHeight: 39),
        child: Row(
          children: [
            AgentBadge(
              agent.label,
              size: 21,
              avatar: false,
              offline: !agent.connected,
              surface: t.l3,
            ),
            const SizedBox(width: 10),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    agent.label +
                        (duplicate
                            ? ' · ${agent.remote ? agent.deviceName : "本机"}'
                            : ''),
                    style: TextStyle(
                      fontSize: t.uiSize,
                      fontWeight: FontWeight.w500,
                    ),
                  ),
                  if (hint.isNotEmpty)
                    Text(
                      hint,
                      style: TextStyle(fontSize: t.captionSize, color: t.muted),
                    ),
                ],
              ),
            ),
            if (id != null)
              Icon(LucideIcons.chevronRight, color: t.secondary, size: 15),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final dir = directory;
    final agents = data.agents.values.toList();
    final preferred = agents.indexWhere((a) => a.host == widget.preferredHost);
    if (preferred > 0) agents.insert(0, agents.removeAt(preferred));
    if (_picking)
      return PopScope(
        canPop: false,
        onPopInvokedWithResult: (popped, _) {
          if (!popped) _pick(null);
        },
        child: _picker(),
      );
    return Column(
      mainAxisSize: MainAxisSize.min,
      children: [
        Padding(
          padding: const EdgeInsets.fromLTRB(20, 12, 10, 10),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  '新建会话',
                  style: TextStyle(
                    fontSize: t.bodySize + 1,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
              RwIconButton(
                icon: LucideIcons.x,
                size: 18,
                extent: 36,
                tooltip: '关闭新建会话',
                onPressed: () => Navigator.of(context).pop(),
              ),
            ],
          ),
        ),
        Flexible(
          child: RwScrollView(
            padding: const EdgeInsets.fromLTRB(16, 0, 16, 14),
            child: Column(
              mainAxisSize: MainAxisSize.min,
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (data.notice.isNotEmpty)
                  _Notice(
                    data.notice,
                    action:
                        data.controllerOnly &&
                            !data.pairingAvailable &&
                            data.needsAgent
                        ? '查看诊断'
                        : data.needsAgent
                        ? data.controllerOnly
                              ? '配对与连接'
                              : 'Agent 与连接'
                        : data.error
                        ? '重试'
                        : !data.ready && !data.starting
                        ? '查看诊断'
                        : null,
                    onTap: () => _route(
                      data.needsAgent
                          ? 'connections'
                          : data.error
                          ? 'refresh'
                          : 'diagnostics',
                    ),
                  ),
                if (data.directories.isNotEmpty) ...[
                  Semantics(
                    label: '选择工作区',
                    child: RwAction(
                      border: t.border2,
                      ripple: false,
                      onPressed: data.canCreate
                          ? () {
                              _input.clear();
                              setState(() {
                                _highlight = 0;
                                _picking = true;
                              });
                            }
                          : null,
                      child: Container(
                        constraints: const BoxConstraints(minHeight: 39),
                        padding: const EdgeInsets.symmetric(horizontal: 10),
                        child: Row(
                          children: [
                            Icon(
                              LucideIcons.folder,
                              size: 16,
                              color: t.secondary,
                            ),
                            const SizedBox(width: 9),
                            Expanded(
                              child: Text(
                                dir?.label ?? '请选择工作区',
                                maxLines: 1,
                                overflow: TextOverflow.ellipsis,
                              ),
                            ),
                            Icon(
                              LucideIcons.chevronDown,
                              size: 16,
                              color: t.secondary,
                            ),
                          ],
                        ),
                      ),
                    ),
                  ),
                  const SizedBox(height: 8),
                  if (dir != null)
                    for (final agent in agents) _launch(agent, dir),
                ] else if (data.notice.isEmpty) ...[
                  const _Notice('尚未发现工作目录'),
                  ..._manage(),
                  if (!data.canAdd && !data.canImport)
                    _Option(
                      '重新加载目录',
                      () => widget.onAction('refresh', {}),
                      icon: LucideIcons.refreshCw,
                    ),
                ],
              ],
            ),
          ),
        ),
      ],
    );
  }
}
