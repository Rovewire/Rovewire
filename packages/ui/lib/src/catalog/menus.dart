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
}) {
  final t = context.rw;
  final navigator = Navigator.of(context);
  final themes = InheritedTheme.capture(from: context, to: navigator.context);
  return showGeneralDialog<void>(
    context: context,
    useRootNavigator: false,
    barrierDismissible: true,
    barrierLabel: '关闭$label',
    barrierColor: anchor != null
        ? Colors.transparent
        : t.dark
        ? const Color(0x7007090d)
        : const Color(0x3d111827),
    transitionDuration: t.fast,
    transitionBuilder: (context, animation, secondaryAnimation, child) {
      final eased = animation.drive(CurveTween(curve: RwTokens.quickCurve));
      return FadeTransition(
        opacity: eased,
        child: AnimatedBuilder(
          animation: eased,
          builder: (context, content) => Transform.translate(
            offset: Offset(0, (above ? 4 : -4) * (1 - eased.value)),
            child: content,
          ),
          child: child,
        ),
      );
    },
    pageBuilder: (route, animation, secondaryAnimation) => themes.wrap(
      Builder(
        builder: (context) {
          final t = context.rw;
          Widget body = live == null
              ? Builder(builder: (inner) => builder(inner, data))
              : ValueListenableBuilder<CatalogData>(
                  valueListenable: live,
                  builder: (inner, current, _) => builder(inner, current),
                );
          final radius = BorderRadius.circular(RwTokens.medium);
          final surface = Semantics(
            namesRoute: true,
            scopesRoute: true,
            label: label,
            explicitChildNodes: true,
            child: Container(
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
            ),
          );
          return SafeArea(
            child: Padding(
              padding: MediaQuery.viewInsetsOf(context),
              child: CustomSingleChildLayout(
                delegate: _Placement(width, anchor, above, search),
                child: surface,
              ),
            ),
          );
        },
      ),
    ),
  );
}

class _Placement extends SingleChildLayoutDelegate {
  _Placement(this.width, this.anchor, this.above, this.search);
  final double width;
  final Rect? anchor;
  final bool above, search;
  double _limit(double h) =>
      math.max(0, search && h > 480 ? math.min(486, h * .74) : h - 24);
  @override
  BoxConstraints getConstraintsForChild(BoxConstraints constraints) {
    final w = math.max(0.0, math.min(width, constraints.maxWidth - 24));
    return BoxConstraints(
      minWidth: w,
      maxWidth: w,
      maxHeight: _limit(constraints.maxHeight),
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
    final x = rect.right - childSize.width;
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
      search != oldDelegate.search;
}

class _Option extends StatelessWidget {
  const _Option(
    this.label,
    this.onTap, {
    this.icon,
    this.agent,
    this.suffix,
    this.selected = false,
  });
  final String label;
  final VoidCallback? onTap;
  final IconData? icon;
  final CatalogAgent? agent;
  final String? suffix;
  final bool selected;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return RwAction(
      onPressed: onTap == null
          ? null
          : () {
              Navigator.of(context).pop();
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
            if (selected) ...[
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
            label == '筛选与分组' && !widget.desktop
                ? frame.top + 44
                : bounds.bottom,
          )
        : bounds;
    _overlay(
      context,
      label: label,
      width: fullWidth ? math.min(320, anchor.width) : 216,
      data: data,
      live: _live,
      anchor: anchor,
      above: above,
      builder: (context, current) => SingleChildScrollView(
        primary: false,
        padding: EdgeInsets.symmetric(horizontal: 6, vertical: above ? 7 : 6),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: mounted ? items(current) : const [],
        ),
      ),
    );
  }

  void _filters(BuildContext anchor) {
    _menu(anchor, '筛选与分组', (current) {
      final options = current.agents.values.where(_device.accepts);
      return [
        const _Caption('会话状态'),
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
        if (current.peerId.isNotEmpty) ...[
          const _Rule(),
          const _Caption('设备'),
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
        const _Rule(),
        const _Caption('工作区分组'),
        for (final group in CatalogGrouping.values)
          _Option(
            group.label,
            () => _change(() {
              _prefs.grouping = group;
              _prefs.recent = false;
            }, layout: true),
            selected: _prefs.grouping == group,
          ),
        const _Rule(),
        const _Caption('Agent'),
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
            suffix: options.any((v) => v != a && v.label == a.label)
                ? a.remote
                      ? a.deviceName
                      : '本机'
                : null,
          ),
        const _Rule(),
        _Option(
          '刷新会话目录',
          current.refreshing ? null : () => _action('refresh'),
          icon: LucideIcons.refreshCw,
        ),
      ];
    });
  }

  void _settings(BuildContext anchor) {
    _menu(
      anchor,
      '快捷设置',
      (current) => [
        Row(
          children: [
            for (final (mode, label, icon) in const [
              ('system', '跟随系统', LucideIcons.monitor),
              ('light', '浅色', LucideIcons.sun),
              ('dark', '深色', LucideIcons.moon),
            ])
              Expanded(
                flex: mode == 'system' ? 14 : 10,
                child: Builder(
                  builder: (context) {
                    final t = context.rw;
                    final selected = mode == current.themeMode;
                    return Tooltip(
                      message: label,
                      child: RwAction(
                        foreground: selected ? t.text : t.secondary,
                        selected: selected,
                        background: selected ? t.active : Colors.transparent,
                        ripple: false,
                        onPressed: () {
                          Navigator.of(context).pop();
                          _action('theme', {'mode': mode});
                        },
                        child: Container(
                          alignment: Alignment.center,
                          constraints: BoxConstraints(minHeight: t.menuRow),
                          child: Wrap(
                            crossAxisAlignment: WrapCrossAlignment.center,
                            alignment: WrapAlignment.center,
                            spacing: 4,
                            children: [
                              Icon(icon, size: 14),
                              Text(
                                label,
                                style: TextStyle(fontSize: t.captionSize + 1),
                              ),
                            ],
                          ),
                        ),
                      ),
                    );
                  },
                ),
              ),
          ],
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
