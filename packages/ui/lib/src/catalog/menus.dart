part of 'sidebar.dart';

typedef _Content = Widget Function(BuildContext, CatalogData);

Future<void> _overlay(
  BuildContext context, {
  required String label,
  required double width,
  required CatalogData data,
  required _Content builder,
  ValueNotifier<CatalogData>? live,
  Rect? anchor,
  bool above = false,
  bool search = false,
  bool cascade = false,
}) {
  final navigator = Navigator.of(context);
  final themes = InheritedTheme.capture(from: context, to: navigator.context);
  return showRwOverlay<void>(
    context: context,
    rootNavigator: false,
    menu: anchor != null,
    barrierLabel: '关闭$label',
    barrierColor: (t) => anchor != null
        ? Colors.transparent
        : t.dark
        ? const Color(0x7007090d)
        : const Color(0x3d111827),
    pageBuilder: (route, animation, secondaryAnimation) => themes.wrap(
      Builder(
        builder: (context) {
          final body = live == null
              ? Builder(builder: (inner) => builder(inner, data))
              : ValueListenableBuilder<CatalogData>(
                  valueListenable: live,
                  builder: (inner, current, _) => builder(inner, current),
                );
          final surface = Semantics(
            namesRoute: true,
            scopesRoute: true,
            label: label,
            explicitChildNodes: true,
            child: cascade ? body : _catalogPanel(context, body),
          );
          return SafeArea(
            child: Padding(
              padding: MediaQuery.viewInsetsOf(context),
              child: CustomSingleChildLayout(
                delegate: _Placement(width, anchor, above, search, cascade),
                child: RwOverlaySurface(
                  progress: animation,
                  menuAbove: anchor == null ? null : above,
                  child: surface,
                ),
              ),
            ),
          );
        },
      ),
    ),
  );
}

Widget _catalogPanel(BuildContext context, Widget body) {
  final t = context.rw;
  final radius = BorderRadius.circular(RwTokens.medium);
  return Container(
    decoration: BoxDecoration(
      color: t.l3,
      borderRadius: radius,
      border: Border.all(color: t.border2),
      boxShadow: [
        BoxShadow(
          color: t.text.withValues(alpha: t.dark ? .025 : .09),
          offset: const Offset(0, 8),
          blurRadius: 24,
        ),
      ],
    ),
    clipBehavior: Clip.antiAlias,
    child: Material(
      animationDuration: Duration.zero,
      type: MaterialType.transparency,
      child: DefaultTextStyle(
        style: TextStyle(
          fontFamily: t.font,
          fontFamilyFallback: RwTokens.fallback,
          fontSize: t.uiSize,
          height: 1.35,
          color: t.text,
        ),
        child: IconTheme(
          data: IconThemeData(color: t.secondary),
          child: body,
        ),
      ),
    ),
  );
}

class _Placement extends SingleChildLayoutDelegate {
  _Placement(this.width, this.anchor, this.above, this.search, this.cascade);
  final double width;
  final Rect? anchor;
  final bool above, search, cascade;
  double _limit(double h) =>
      math.max(0, search && h > 480 ? math.min(486, h * .74) : h - 24);
  @override
  BoxConstraints getConstraintsForChild(BoxConstraints constraints) {
    final w = math.max(0.0, math.min(width, constraints.maxWidth - 24));
    return BoxConstraints(
      minWidth: cascade ? 0 : w,
      maxWidth: w,
      maxHeight: cascade
          ? math.max(0, constraints.maxHeight - anchor!.bottom - 14)
          : _limit(constraints.maxHeight),
    );
  }

  @override
  Offset getPositionForChild(Size size, Size childSize) {
    final rect = anchor;
    if (rect == null)
      return Offset(
        (size.width - childSize.width) / 2,
        (size.height - (search ? _limit(size.height) : childSize.height)) / 2,
      );
    final x = cascade ? rect.left : rect.right - childSize.width;
    final down = rect.bottom + 6, up = rect.top - childSize.height - 6;
    final y = above || down + childSize.height > size.height - 8 && up >= 8
        ? up
        : down;
    return Offset(
      x.clamp(8.0, math.max(8, size.width - childSize.width - 8)),
      y.clamp(8.0, math.max(8, size.height - childSize.height - 8)),
    );
  }

  @override
  bool shouldRelayout(_Placement oldDelegate) =>
      width != oldDelegate.width ||
      anchor != oldDelegate.anchor ||
      above != oldDelegate.above ||
      search != oldDelegate.search ||
      cascade != oldDelegate.cascade;
}

class _Option extends StatelessWidget {
  const _Option(
    this.label,
    this.onTap, {
    this.icon,
    this.agent,
    this.suffix,
    this.selected = false,
    this.submenu = false,
    this.keepOpen = false,
  });
  final String label;
  final VoidCallback? onTap;
  final IconData? icon;
  final CatalogAgent? agent;
  final String? suffix;
  final bool selected, submenu, keepOpen;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return RwAction(
      onPressed: onTap == null
          ? null
          : () {
              if (!submenu && !keepOpen) Navigator.of(context).pop();
              onTap!();
            },
      ripple: false,
      selected: selected,
      background: selected ? t.hover : Colors.transparent,
      child: Container(
        constraints: BoxConstraints(minHeight: t.menuRow),
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 4),
        child: Row(
          children: [
            if (icon != null) ...[
              Icon(icon, size: 16),
              const SizedBox(width: 8),
            ],
            if (agent != null) ...[
              AgentBadge(
                agent!.label,
                size: 15,
                avatar: false,
                offline: !agent!.connected,
                surface: t.l3,
              ),
              const SizedBox(width: 7),
            ],
            Expanded(
              child: Text(label, style: TextStyle(fontSize: t.uiSize)),
            ),
            if (suffix != null)
              ConstrainedBox(
                constraints: const BoxConstraints(maxWidth: 86),
                child: Text(
                  suffix!,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(color: t.muted, fontSize: t.captionSize),
                ),
              ),
            if (submenu)
              Icon(LucideIcons.chevronRight, size: 15, color: t.muted)
            else if (selected) ...[
              const SizedBox(width: 6),
              Icon(LucideIcons.check, size: 15, color: t.accentBright),
            ],
          ],
        ),
      ),
    );
  }
}

class _Caption extends StatelessWidget {
  const _Caption(this.label, {this.agent});
  final String label;
  final CatalogAgent? agent;

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
    child: Row(
      children: [
        if (agent != null) ...[
          AgentBadge(
            agent!.label,
            size: 16,
            avatar: false,
            offline: !agent!.connected,
            surface: context.rw.l3,
          ),
          const SizedBox(width: 7),
        ],
        Expanded(
          child: Text(
            label,
            style: TextStyle(
              color: context.rw.muted,
              fontSize: context.rw.captionSize,
              height: 1.4,
            ),
          ),
        ),
      ],
    ),
  );
}

class _Rule extends StatelessWidget {
  const _Rule();
  @override
  Widget build(BuildContext context) => Container(
    height: 1,
    color: context.rw.border,
    margin: const EdgeInsets.symmetric(vertical: 6),
  );
}

enum _FilterSection {
  status('会话状态', LucideIcons.listFilter),
  device('设备', LucideIcons.monitor),
  agent('Agent', LucideIcons.bot),
  grouping('工作区分组', LucideIcons.folders);

  const _FilterSection(this.label, this.icon);
  final String label;
  final IconData icon;
}

class _FilterMenu extends StatefulWidget {
  const _FilterMenu({required this.sections, required this.refresh});
  final Map<_FilterSection, List<Widget> Function()> sections;
  final Widget refresh;

  @override
  State<_FilterMenu> createState() => _FilterMenuState();
}

class _FilterMenuState extends State<_FilterMenu> {
  _FilterSection? _section;

  void _show(_FilterSection? section) {
    if (section != _section) setState(() => _section = section);
  }

  Widget _panel(
    double width,
    List<Widget> items, {
    _FilterSection? section,
    bool back = false,
  }) {
    final compact = MediaQuery.sizeOf(context).width <= 780;
    final options = RwScrollArea(
      key: ValueKey(section),
      builder: (wheel) => ListView.builder(
        controller: wheel,
        shrinkWrap: true,
        padding: const EdgeInsets.all(6),
        itemCount: items.length,
        itemBuilder: (_, i) => compact && items[i] is! _Rule
            ? ConstrainedBox(
                constraints: const BoxConstraints(minHeight: 44),
                child: items[i],
              )
            : items[i],
      ),
    );
    return SizedBox(
      width: width,
      child: _catalogPanel(
        context,
        back && section != null
            ? Column(
                mainAxisSize: MainAxisSize.min,
                children: [
                  Padding(
                    padding: const EdgeInsets.fromLTRB(6, 6, 6, 0),
                    child: SizedBox(
                      height: 44,
                      child: _Option(
                        section.label,
                        () => _show(null),
                        icon: LucideIcons.chevronLeft,
                        keepOpen: true,
                      ),
                    ),
                  ),
                  Flexible(child: options),
                ],
              )
            : options,
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final active = widget.sections.containsKey(_section) ? _section : null;
    return LayoutBuilder(
      builder: (context, bounds) {
        final sideBySide =
            MediaQuery.sizeOf(context).width > 780 &&
            bounds.maxWidth >= 422 &&
            bounds.maxHeight >= 180;
        final width = sideBySide ? 182.0 : math.min(264.0, bounds.maxWidth);
        if (!sideBySide && active != null) {
          return _panel(
            width,
            widget.sections[active]!(),
            section: active,
            back: true,
          );
        }
        final categories = _panel(width, [
          for (final section in widget.sections.keys)
            MouseRegion(
              onEnter: sideBySide ? (_) => _show(section) : null,
              child: _Option(
                section.label,
                () => _show(section),
                icon: section.icon,
                selected: active == section,
                submenu: true,
              ),
            ),
          const _Rule(),
          MouseRegion(onEnter: (_) => _show(null), child: widget.refresh),
        ]);
        if (!sideBySide) return categories;
        return Row(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            categories,
            if (active != null) ...[
              const SizedBox(width: 6),
              Padding(
                padding: EdgeInsets.only(
                  top: math.min(
                    widget.sections.keys.toList().indexOf(active) *
                        context.rw.menuRow,
                    bounds.maxHeight - 128,
                  ),
                ),
                child: _panel(234, widget.sections[active]!(), section: active),
              ),
            ],
          ],
        );
      },
    );
  }
}

extension _Menus on _CatalogSidebarState {
  void _menu(
    BuildContext target,
    String label,
    List<Widget> Function(CatalogData) items, {
    bool above = false,
    bool fullWidth = true,
  }) {
    final box = target.findRenderObject() as RenderBox;
    final bar = context.findRenderObject() as RenderBox;
    final overlay = Navigator.of(context).overlay!.context.findRenderObject();
    final bounds = box.localToGlobal(Offset.zero, ancestor: overlay) & box.size;
    final frame = bar.localToGlobal(Offset.zero, ancestor: overlay) & bar.size;
    final anchor = fullWidth
        ? Rect.fromLTRB(
            frame.left + 12,
            bounds.top - (above ? 1 : 0),
            frame.right - (_compact ? 12 : 13),
            bounds.bottom,
          )
        : bounds;
    _overlay(
      context,
      label: label,
      width: fullWidth
          ? math.min(_compact && above ? 480 : 320, anchor.width)
          : 216,
      data: data,
      live: _live,
      anchor: anchor,
      above: above,
      builder: (context, current) {
        final entries = mounted ? items(current) : const <Widget>[];
        return RwScrollArea(
          builder: (wheel) => ListView.builder(
            controller: wheel,
            shrinkWrap: true,
            padding: EdgeInsets.symmetric(
              horizontal: 6,
              vertical: above ? 7 : 6,
            ),
            itemCount: entries.length,
            itemBuilder: (_, i) => entries[i],
          ),
        );
      },
    );
  }

  void _filters(BuildContext target) {
    final box = target.findRenderObject() as RenderBox;
    final overlay = Navigator.of(context).overlay!.context.findRenderObject();
    final bounds = box.localToGlobal(Offset.zero, ancestor: overlay) & box.size;
    _overlay(
      context,
      label: '筛选与分组',
      width: 422,
      anchor: bounds,
      cascade: true,
      data: data,
      live: _live,
      builder: (_, current) {
        if (!mounted) return const SizedBox.shrink();
        return _FilterMenu(
          sections: {
            _FilterSection.status: () => [
              for (final f in [
                CatalogFilter.all,
                CatalogFilter.running,
                CatalogFilter.awaiting,
              ])
                _Option(
                  f == CatalogFilter.all ? '全部' : f.label,
                  () => _change(() => _filter = f),
                  suffix: '${_view.count(f)}',
                  selected: _filter == f,
                ),
            ],
            if (!current.controllerOnly && current.peerId.isNotEmpty)
              _FilterSection.device: () => [
                for (final d in CatalogDevice.values)
                  _Option(
                    d.label(current),
                    () => _change(() {
                      _device = d;
                      final agent = current.agents[_host];
                      if (agent != null && !d.accepts(agent)) _host = '';
                    }),
                    selected: _device == d,
                  ),
              ],
            _FilterSection.agent: () {
              final options = current.agents.values
                  .where(_device.accepts)
                  .toList(growable: false);
              final names = <String>{}, repeated = <String>{};
              for (final agent in options) {
                if (!names.add(agent.label)) repeated.add(agent.label);
              }
              return [
                _Option(
                  '全部 Agent',
                  () => _change(() => _host = ''),
                  selected: _host.isEmpty,
                ),
                for (final a in options)
                  _Option(
                    a.label,
                    () => _change(() => _host = a.host),
                    agent: a,
                    selected: _host == a.host,
                    suffix: repeated.contains(a.label)
                        ? a.remote
                              ? a.deviceName
                              : '本机'
                        : null,
                  ),
              ];
            },
            _FilterSection.grouping: () => [
              for (final group in CatalogGrouping.values)
                _Option(
                  group.label,
                  () => _change(() {
                    _prefs.grouping = group;
                    _prefs.recent = false;
                  }, layout: true),
                  selected: _prefs.grouping == group,
                ),
            ],
          },
          refresh: _Option(
            '刷新会话目录',
            current.refreshing ? null : () => _action('refresh'),
            icon: LucideIcons.refreshCw,
          ),
        );
      },
    );
  }

  void _settings(BuildContext anchor) {
    _menu(
      anchor,
      '快捷设置',
      (current) => [
        ColorModeControl(
          quick: true,
          mode: current.themeMode,
          onChanged: (mode) {
            Navigator.of(context).pop();
            _action('theme', {'mode': mode});
          },
        ),
        const _Rule(),
        _Option(
          '连接与诊断',
          () => _action('diagnostics'),
          icon: LucideIcons.activity,
        ),
        _Option(
          '全部设置',
          () => _action('settings'),
          icon: LucideIcons.slidersHorizontal,
        ),
      ],
      above: true,
    );
  }

  void _actions(BuildContext anchor, CatalogEntry source) {
    _menu(anchor, source.group == null ? '会话操作' : '分组操作', (current) {
      final index = _view.indices[source.id];
      if (index == null) return [const _Caption('会话目录已更新')];
      final entry = _view.entries[index], group = entry.group;
      if (group != null)
        return [
          if (_canLaunch(group))
            _Option(
              '在此目录新建会话',
              () => _new(group.directory, group.agent),
              icon: LucideIcons.plus,
            ),
          if (group.sessions.isNotEmpty)
            _Option(
              entry.closed ? '展开分组' : '收起分组',
              () => _toggle(group),
              icon: entry.closed
                  ? LucideIcons.chevronRight
                  : LucideIcons.chevronDown,
            ),
        ];
      final s = entry.session!;
      final active = s.key.isNotEmpty && s.key == widget.selectedKey;
      return [
        _Caption(s.agent.label, agent: s.agent),
        _Option(
          s.offline
              ? '查看只读快照'
              : active
              ? '返回当前会话'
              : '打开会话',
          s.enabled ? () => _select(s.row) : null,
          icon: LucideIcons.messageSquare,
        ),
        _Option(
          '会话详情',
          s.enabled ? () => _action('activity', s.row) : null,
          icon: LucideIcons.panelRight,
        ),
        _Option(
          '文件收发箱',
          s.enabled && !s.offline ? () => _action('files', s.row) : null,
          icon: LucideIcons.inbox,
        ),
        if (!s.offline &&
            current.canCreate &&
            s.directory.target(s.agent) == s.workspaceId)
          _Option(
            '在此目录新建会话',
            () => _new(s.directory, s.agent),
            icon: LucideIcons.plus,
          ),
        if (!s.enabled) _Caption(s.offline ? '设备离线，暂无可查看的快照' : '等待会话连接就绪'),
      ];
    }, fullWidth: false);
  }
}
