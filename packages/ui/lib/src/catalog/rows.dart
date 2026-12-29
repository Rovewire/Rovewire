part of 'sidebar.dart';

class _AddWorkspace extends StatelessWidget {
  const _AddWorkspace({required this.labelled, required this.onPressed});
  final bool labelled;
  final VoidCallback? onPressed;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Tooltip(
      message: '新建工作区',
      excludeFromSemantics: labelled,
      child: RwAction(
        foreground: t.secondary,
        onPressed: onPressed,
        ripple: false,
        child: Padding(
          padding: const EdgeInsets.all(6),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              SizedBox.square(
                dimension: 18,
                child: Stack(
                  children: [
                    const Align(
                      alignment: Alignment.bottomLeft,
                      child: Icon(LucideIcons.folder, size: 16),
                    ),
                    Positioned(
                      top: 0,
                      right: 0,
                      child: ColoredBox(
                        color: t.l1,
                        child: const Icon(LucideIcons.plus, size: 10),
                      ),
                    ),
                  ],
                ),
              ),
              if (labelled) ...[
                const SizedBox(width: 5),
                Text('新建工作区', style: TextStyle(fontSize: t.captionSize)),
              ],
            ],
          ),
        ),
      ),
    );
  }
}

class _Command extends StatelessWidget {
  const _Command({
    required this.label,
    required this.onTap,
    this.icon,
    this.trailing,
    this.height = 30,
    this.active = false,
    this.alignLeft = false,
    this.tooltip,
    this.status,
  });
  final String label;
  final String? tooltip;
  final String? status;
  final VoidCallback? onTap;
  final IconData? icon, trailing;
  final double height;
  final bool active, alignLeft;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final child = RwAction(
      onPressed: onTap,
      selected: active,
      foreground: active ? t.accentBright : t.secondary,
      ripple: active,
      child: Container(
        constraints: BoxConstraints(minHeight: height),
        padding: EdgeInsets.symmetric(horizontal: alignLeft ? 9 : 6),
        child: Row(
          mainAxisSize: alignLeft ? MainAxisSize.max : MainAxisSize.min,
          mainAxisAlignment: alignLeft
              ? MainAxisAlignment.start
              : MainAxisAlignment.center,
          children: [
            if (icon != null) ...[
              Icon(icon, size: alignLeft ? 18 : 16),
              SizedBox(width: alignLeft ? 9 : 6),
            ],
            Flexible(
              fit: status == null ? FlexFit.loose : FlexFit.tight,
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontWeight: active ? FontWeight.w600 : FontWeight.w400,
                  fontSize: t.uiSize,
                ),
              ),
            ),
            if (status case final message?) ...[
              const SizedBox(width: 4),
              Expanded(
                flex: 2,
                child: Text(
                  message,
                  maxLines: 1,
                  textAlign: TextAlign.end,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(color: t.muted, fontSize: t.captionSize),
                ),
              ),
            ],
            if (trailing != null) ...[
              const SizedBox(width: 4),
              Icon(trailing, size: 14),
            ],
          ],
        ),
      ),
    );
    return tooltip == null ? child : Tooltip(message: tooltip!, child: child);
  }
}

class _Signal extends StatelessWidget {
  const _Signal(this.signal);
  final SessionSignal signal;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    if (signal == SessionSignal.running) return const RwRunningRing();
    final (color, label) = switch (signal) {
      SessionSignal.attention => (t.warn, '待处理'),
      SessionSignal.failed => (t.danger, '上轮失败'),
      SessionSignal.completed => (t.completed, '已完成'),
      _ => (null, ''),
    };
    if (color == null) return const SizedBox.shrink();
    return Semantics(
      label: label,
      child: DecoratedBox(
        key: ValueKey(signal),
        decoration: BoxDecoration(shape: BoxShape.circle, color: color),
        child: const SizedBox.square(dimension: 7),
      ),
    );
  }
}

class _Notice extends StatelessWidget {
  const _Notice(this.text, {this.action, this.onTap});
  final String text;
  final String? action;
  final VoidCallback? onTap;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Semantics(
      liveRegion: true,
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 12),
        child: Column(
          children: [
            Text(
              text,
              textAlign: TextAlign.center,
              style: TextStyle(color: t.muted, fontSize: t.uiSize, height: 1.6),
            ),
            if (action != null) ...[
              const SizedBox(height: 8),
              RwButton(label: action!, onPressed: onTap, compact: true),
            ],
          ],
        ),
      ),
    );
  }
}

class _Page extends StatelessWidget {
  const _Page({
    required this.agent,
    required this.data,
    required this.onAction,
  });
  final CatalogAgent agent;
  final CatalogData data;
  final CatalogAction onAction;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final blocked =
        !data.ready ||
        data.refreshing ||
        data.loading ||
        agent.pageState == 'loading';
    final source = data.peerId.isEmpty
        ? ''
        : ' · ${agent.remote ? agent.deviceName : "本机"}';
    return RwAction(
      foreground: t.secondary,
      ripple: false,
      onPressed: blocked
          ? null
          : () {
              if (agent.failed) {
                onAction('refresh', {});
              } else {
                onAction('loadMore', {'host': agent.host, 'page': agent.next});
              }
            },
      child: Container(
        alignment: Alignment.center,
        padding: const EdgeInsets.all(8),
        constraints: const BoxConstraints(minHeight: 34),
        child: Text(
          agent.pageLabel + source,
          textAlign: TextAlign.center,
          style: TextStyle(fontSize: t.captionSize),
        ),
      ),
    );
  }
}

class _TreeRow extends StatefulWidget {
  const _TreeRow({
    super.key,
    required this.entry,
    required this.selected,
    required this.compact,
    required this.recent,
    required this.focus,
    required this.move,
    required this.onPressed,
    required this.onMenu,
    required this.onCreate,
  });
  final CatalogEntry entry;
  final bool selected, compact, recent;
  final Map<String, FocusNode> focus;
  final ValueChanged<LogicalKeyboardKey> move;
  final VoidCallback? onPressed, onCreate;
  final ValueChanged<BuildContext> onMenu;

  @override
  State<_TreeRow> createState() => _TreeRowState();
}

class _TreeRowState extends State<_TreeRow> {
  final _node = FocusNode();
  bool _hover = false, _focused = false;

  @override
  void initState() {
    super.initState();
    widget.focus[widget.entry.id] = _node;
  }

  @override
  void dispose() {
    if (widget.focus[widget.entry.id] == _node)
      widget.focus.remove(widget.entry.id);
    _node.dispose();
    super.dispose();
  }

  void _menu() => widget.onMenu(context);

  Widget _group(CatalogGroup group, bool hot) {
    final t = context.rw;
    final closed = widget.entry.closed;
    final agent = group.agent;
    final dir = group.directory;
    final name = group.name;
    final offline = agent != null && !agent.connected;
    final title = Text(
      name,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: TextStyle(fontSize: t.uiSize, fontWeight: FontWeight.w600),
    );
    final device = dir?.remote == true && !group.isAgent
        ? dir!.deviceName
        : null;
    return Semantics(
      expanded: group.sessions.isEmpty ? null : !closed,
      child: Tooltip(
        triggerMode: TooltipTriggerMode.manual,
        message: [
          dir?.path.isNotEmpty == true ? dir!.path : name,
          if (dir?.remote == true) dir!.deviceName,
        ].join(' · '),
        excludeFromSemantics: true,
        child: Padding(
          padding: EdgeInsets.only(left: 9 + 14.0 * group.depth, right: 9),
          child: Row(
            children: [
              SizedBox(
                width: 17,
                child: closed || hot && group.sessions.isNotEmpty
                    ? AnimatedRotation(
                        duration: t.panel,
                        curve: RwTokens.panelCurve,
                        turns: closed ? 0 : .25,
                        child: const Icon(LucideIcons.chevronRight, size: 16),
                      )
                    : group.isAgent
                    ? AgentBadge(agent!.label, size: 16, offline: offline)
                    : const Icon(LucideIcons.folder, size: 16),
              ),
              const SizedBox(width: 8),
              Expanded(
                child: device == null
                    ? title
                    : LayoutBuilder(
                        builder: (_, constraints) => Row(
                          children: [
                            Flexible(child: title),
                            const SizedBox(width: 4),
                            ConstrainedBox(
                              constraints: BoxConstraints(
                                maxWidth: constraints.maxWidth * .42,
                              ),
                              child: Text(
                                '· $device',
                                overflow: TextOverflow.ellipsis,
                                maxLines: 1,
                                style: TextStyle(
                                  color: t.muted,
                                  fontSize: t.captionSize,
                                ),
                              ),
                            ),
                          ],
                        ),
                      ),
              ),
              if (closed && group.signal != SessionSignal.none) ...[
                const SizedBox(width: 5),
                _Signal(group.signal),
              ],
              const SizedBox(width: 8),
              ConstrainedBox(
                constraints: const BoxConstraints(minWidth: 21),
                child: Opacity(
                  opacity:
                      widget.onCreate != null && (hot || group.sessions.isEmpty)
                      ? 0
                      : 1,
                  child: Text(
                    '${group.sessions.length}',
                    textAlign: TextAlign.end,
                    style: TextStyle(fontSize: t.captionSize, color: t.muted),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final entry = widget.entry, s = entry.session;
    final hot = _hover || _focused;
    final t = context.rw;
    final canOpen = widget.onPressed != null;
    final showButton = s != null
        ? hot && canOpen
        : widget.onCreate != null && (hot || entry.group!.sessions.isEmpty);
    return Focus(
      canRequestFocus: false,
      onFocusChange: (v) {
        if (mounted && _focused != v) setState(() => _focused = v);
      },
      onKeyEvent: (node, event) {
        if (event is! KeyDownEvent && event is! KeyRepeatEvent)
          return KeyEventResult.ignored;
        final k = event.logicalKey;
        if ([
          LogicalKeyboardKey.arrowUp,
          LogicalKeyboardKey.arrowDown,
          LogicalKeyboardKey.home,
          LogicalKeyboardKey.end,
        ].contains(k)) {
          widget.move(k);
        } else if (entry.group != null &&
            entry.group!.sessions.isNotEmpty &&
            (k == LogicalKeyboardKey.arrowRight && entry.closed ||
                k == LogicalKeyboardKey.arrowLeft && !entry.closed)) {
          widget.onPressed?.call();
        } else if (k == LogicalKeyboardKey.contextMenu) {
          _menu();
        } else {
          return KeyEventResult.ignored;
        }
        return KeyEventResult.handled;
      },
      child: MouseRegion(
        onEnter: (_) => setState(() => _hover = true),
        onExit: (_) => setState(() => _hover = false),
        child: GestureDetector(
          onSecondaryTap: canOpen ? _menu : null,
          child: Stack(
            fit: StackFit.expand,
            children: [
              RwAction(
                focusNode: _node,
                scale: false,
                selected: widget.selected,
                ripple: s != null,
                onLongPress: canOpen ? _menu : null,
                onPressed: widget.onPressed,
                foreground: s == null || widget.selected || hot
                    ? t.text
                    : s.readOnly
                    ? t.muted
                    : t.secondary,
                child: s != null
                    ? _SessionContent(
                        session: s,
                        depth: entry.depth,
                        recent: widget.recent,
                        selected: widget.selected,
                        hot: showButton,
                      )
                    : _group(entry.group!, hot),
              ),
              if (showButton)
                Positioned(
                  right: 1,
                  top: widget.recent ? 6 : 0,
                  bottom: widget.recent ? null : 0,
                  height: widget.recent ? 24 : null,
                  child: Align(
                    alignment: Alignment.centerRight,
                    child: RwIconButton(
                      icon: s == null ? LucideIcons.plus : LucideIcons.ellipsis,
                      tooltip: s == null
                          ? '在此目录新建会话'
                          : '${s.displayTitle} · 会话操作',
                      extent: widget.compact ? 36 : 28,
                      onPressed: s == null ? widget.onCreate : _menu,
                    ),
                  ),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

class _SessionContent extends StatelessWidget {
  const _SessionContent({
    required this.session,
    this.recent = false,
    this.selected = false,
    this.hot = false,
    this.search = false,
    this.depth = 0,
  });
  final CatalogSession session;
  final bool recent, selected, hot, search;
  final int depth;

  @override
  Widget build(BuildContext context) {
    final s = session, t = context.rw;
    final bg = search ? t.l3 : t.l1;
    final surface = selected ? Color.alphaBlend(t.accentSoft, bg) : bg;
    final time = s.relativeTime();
    final status = s.status;
    final caption = TextStyle(
      fontSize: t.captionSize,
      color: t.muted,
      height: 1.35,
    );
    final title = Text(
      s.displayTitle,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: TextStyle(
        fontSize: t.uiSize,
        height: 1.35,
        fontWeight: selected || recent || s.unread
            ? FontWeight.w600
            : FontWeight.w400,
      ),
    );
    final stamp = Text(
      time,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: caption,
    );
    final marks = <Widget>[
      if (s.hasDraft)
        Icon(
          LucideIcons.pencilLine,
          size: 13,
          color: t.secondary,
          semanticLabel: '有未发送草稿',
        ),
    ];
    final signals = <Widget>[
      if (s.external && s.signal == SessionSignal.running) _Signal(s.signal),
      if (s.offline || !s.awaiting && (s.external || s.readOnly && !s.running))
        Text(
          s.offline
              ? '离线'
              : s.external
              ? '外部运行中'
              : '只读',
          maxLines: 1,
          style: caption,
        ),
      if (s.awaiting && s.pendingCount > 1)
        Text('${s.pendingCount}', style: caption.copyWith(color: t.warn)),
      if (s.signal != SessionSignal.none &&
          !(s.external && s.signal == SessionSignal.running))
        _Signal(s.signal),
    ];
    final description = [
      s.agent.label,
      s.displayTitle,
      s.location,
      if (s.unread) '未读',
      if (status.isNotEmpty) status,
      if (s.origin.isNotEmpty) '分支来源 · ${s.origin}',
    ].join(' · ');
    return Tooltip(
      triggerMode: TooltipTriggerMode.manual,
      message: description,
      excludeFromSemantics: true,
      child: Semantics(
        hint: status.isEmpty ? null : status,
        child: LayoutBuilder(
          builder: (context, box) {
            final roomy = box.maxWidth > 249;
            final left = search
                ? 14.0
                : recent
                ? roomy
                      ? 9.0
                      : 6.0
                : depth > 0
                ? 48.0
                : roomy
                ? 24.0
                : 19.0;
            final right = search ? 10.0 : 9.0;
            final maxSignal = box.maxWidth * .37;
            return Padding(
              padding: EdgeInsets.only(left: left, right: right),
              child: Row(
                children: [
                  if (depth == 0) ...[
                    AgentBadge(
                      s.agent.label,
                      size: recent ? 34 : 16,
                      avatar: true,
                      announce: true,
                      offline: s.offline,
                      surface: surface,
                    ),
                    SizedBox(
                      width: recent
                          ? roomy
                                ? 11
                                : 7
                          : search
                          ? 9
                          : 8,
                    ),
                  ],
                  if (recent)
                    Expanded(
                      child: Column(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          Row(
                            children: [
                              Expanded(child: title),
                              const SizedBox(width: 6),
                              Opacity(opacity: hot ? 0 : 1, child: stamp),
                            ],
                          ),
                          const SizedBox(height: 4),
                          Row(
                            children: [
                              Expanded(
                                child: Text(
                                  s.location,
                                  style: caption,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                ),
                              ),
                              if (marks.isNotEmpty || signals.isNotEmpty)
                                _Signals([...marks, ...signals], maxSignal),
                            ],
                          ),
                        ],
                      ),
                    )
                  else ...[
                    Expanded(
                      child: Row(
                        children: [
                          Flexible(child: title),
                          for (final mark in marks) ...[
                            const SizedBox(width: 4),
                            mark,
                          ],
                        ],
                      ),
                    ),
                    if (search) ...[
                      const SizedBox(width: 8),
                      ConstrainedBox(
                        constraints: BoxConstraints(
                          maxWidth: box.maxWidth * .22,
                        ),
                        child: Text(
                          s.agent.label,
                          style: caption,
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                        ),
                      ),
                    ],
                    if (signals.isNotEmpty || time.isNotEmpty || !search) ...[
                      const SizedBox(width: 8),
                      // The action takes over the same trailing slot. Keep both
                      // the title width and the accessible status unchanged.
                      ConstrainedBox(
                        constraints: BoxConstraints(
                          minWidth: search ? 0 : math.min(22, maxSignal),
                          maxWidth: maxSignal,
                        ),
                        child: Align(
                          alignment: Alignment.centerRight,
                          widthFactor: 1,
                          child: Opacity(
                            opacity: hot ? 0 : 1,
                            alwaysIncludeSemantics: true,
                            child: signals.isEmpty
                                ? stamp
                                : _Signals(signals, maxSignal),
                          ),
                        ),
                      ),
                    ],
                  ],
                ],
              ),
            );
          },
        ),
      ),
    );
  }
}

class _Signals extends StatelessWidget {
  const _Signals(this.children, this.maxWidth);
  final List<Widget> children;
  final double maxWidth;
  @override
  Widget build(BuildContext context) => ConstrainedBox(
    constraints: BoxConstraints(maxWidth: maxWidth),
    child: FittedBox(
      fit: BoxFit.scaleDown,
      child: Row(
        mainAxisSize: MainAxisSize.min,
        spacing: 4,
        children: children,
      ),
    ),
  );
}
