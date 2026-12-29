part of 'panel.dart';

extension on WorkspaceTab {
  String get title => switch (this) {
    WorkspaceTab.files => '打开文件',
    WorkspaceTab.context => '上下文',
    WorkspaceTab.changes => '文件变更',
  };
  IconData get icon => switch (this) {
    WorkspaceTab.files => LucideIcons.folderOpen,
    WorkspaceTab.context => LucideIcons.listChecks,
    WorkspaceTab.changes => LucideIcons.fileDiff,
  };
}

// Keep reading positions and preferences only. File contents belong to the
// active preview and are discarded on deactivation.
class _Tab {
  _Tab(this.kind, this.path);
  final WorkspaceTab kind;
  final String? path;
  final focus = FocusNode();
  final positions = PageStorageBucket();
  bool picking = false, source = false, invalid = false;
  bool? wrap;
  String get label => path == null ? kind.title : fileName(path!);
  String get title => path ?? kind.title;
  void dispose() => focus.dispose();
}

String _suffix(_Tab tab, List<_Tab> tabs) {
  if (tab.path == null) return '';
  final peers = tabs
      .where((t) => t.path != null && t.label == tab.label)
      .toList();
  if (peers.length == 1) return '';
  String suffix(_Tab item, int depth) {
    final parts = item.path!.split('/')..removeLast();
    if (parts.length < depth) return './${parts.join('/')}';
    return parts.skip(parts.length - depth).join('/');
  }

  for (int n = 1; n <= 32; n++) {
    final label = suffix(tab, n);
    if (peers.every((item) => item == tab || suffix(item, n) != label))
      return label;
  }
  return fileParent(tab.path!);
}

class _Header extends StatelessWidget {
  const _Header({
    required this.tabs,
    required this.active,
    required this.panel,
    required this.activate,
    required this.remove,
    required this.open,
  });
  final List<_Tab> tabs;
  final _Tab active;
  final WorkspacePanel panel;
  final ValueChanged<_Tab> activate;
  final ValueChanged<_Tab> remove;
  final ValueChanged<WorkspaceTab> open;

  KeyEventResult _key(_Tab tab, KeyEvent event) {
    if (event is! KeyDownEvent) return KeyEventResult.ignored;
    final index = tabs.indexOf(tab);
    if (index < 0) return KeyEventResult.ignored;
    if (event.logicalKey == LogicalKeyboardKey.delete) {
      remove(tab);
      return KeyEventResult.handled;
    }
    final next = switch (event.logicalKey) {
      LogicalKeyboardKey.arrowLeft => (index - 1) % tabs.length,
      LogicalKeyboardKey.arrowRight => (index + 1) % tabs.length,
      LogicalKeyboardKey.home => 0,
      LogicalKeyboardKey.end => tabs.length - 1,
      _ => null,
    };
    if (next == null) return KeyEventResult.ignored;
    activate(tabs[next]);
    return KeyEventResult.handled;
  }

  Widget _tab(BuildContext context, _Tab tab, double maxWidth) {
    final t = context.rw;
    final current = tab == active;
    final suffix = _suffix(tab, tabs);
    final color = current ? t.text : t.secondary;
    return Padding(
      key: ObjectKey(tab),
      padding: const EdgeInsets.only(right: 4),
      child: ConstrainedBox(
        constraints: BoxConstraints(maxWidth: maxWidth),
        child: DecoratedBox(
          decoration: BoxDecoration(
            color: current ? t.active : null,
            borderRadius: BorderRadius.circular(RwTokens.small),
          ),
          child: Row(
            mainAxisSize: MainAxisSize.min,
            children: [
              Flexible(
                child: Focus(
                  canRequestFocus: false,
                  onKeyEvent: (_, e) => _key(tab, e),
                  child: Tooltip(
                    message: tab.title,
                    excludeFromSemantics: true,
                    child: RwAction(
                      selected: current,
                      background: Colors.transparent,
                      foreground: color,
                      focusNode: tab.focus,
                      onPressed: () => activate(tab),
                      ripple: false,
                      child: Semantics(
                        label: tab.title,
                        excludeSemantics: true,
                        child: Container(
                          constraints: BoxConstraints(
                            minHeight: math.max(t.menuRow, 32),
                          ),
                          padding: const EdgeInsets.fromLTRB(11, 3, 9, 3),
                          child: Row(
                            mainAxisSize: MainAxisSize.min,
                            children: [
                              _fileGlyph(
                                tab.path == null
                                    ? tab.kind.icon
                                    : _icon(tab.path!),
                                color,
                              ),
                              const SizedBox(width: 6),
                              Flexible(
                                flex: 3,
                                child: Text(
                                  tab.label,
                                  maxLines: 1,
                                  overflow: TextOverflow.ellipsis,
                                  style: TextStyle(
                                    color: color,
                                    fontSize: t.uiSize,
                                  ),
                                ),
                              ),
                              if (suffix.isNotEmpty) ...[
                                const SizedBox(width: 5),
                                Flexible(
                                  flex: 2,
                                  child: Text(
                                    suffix,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      color: t.muted,
                                      fontSize: t.captionSize,
                                    ),
                                  ),
                                ),
                              ],
                            ],
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
              const SizedBox(width: 1),
              RwIconButton(
                icon: LucideIcons.x,
                tooltip: '关闭 ${tab.title}',
                onPressed: () => remove(tab),
                color: t.muted,
                extent: 26,
                size: 14,
              ),
              const SizedBox(width: 3),
            ],
          ),
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return LayoutBuilder(
      builder: (context, c) {
        final narrow = c.maxWidth < 530;
        final gap = narrow ? 3.0 : 6.0;
        final maxWidth = narrow
            ? math.min(200.0, c.maxWidth * .56)
            : (c.maxWidth * .38).clamp(148.0, 246.0);
        return Container(
          constraints: BoxConstraints(
            minHeight: MediaQuery.sizeOf(context).height < 490 ? 42 : 54,
          ),
          decoration: BoxDecoration(
            border: Border(bottom: BorderSide(color: t.border)),
          ),
          padding: EdgeInsets.symmetric(horizontal: narrow ? 8 : 10),
          child: Row(
            children: [
              if (panel.leading case final control?) ...[
                control,
                SizedBox(width: gap),
              ],
              Expanded(
                child: Row(
                  children: [
                    if (tabs.isNotEmpty) ...[
                      Flexible(
                        child: RwScrollView(
                          scrollDirection: Axis.horizontal,
                          child: Row(
                            children: [
                              for (final tab in tabs)
                                _tab(context, tab, maxWidth),
                            ],
                          ),
                        ),
                      ),
                      _TabMenu(canBrowse: panel.data.canBrowse, open: open),
                    ],
                  ],
                ),
              ),
              if (panel.onExpand != null && tabs.isNotEmpty) ...[
                RwIconButton(
                  icon: panel.expanded
                      ? LucideIcons.minimize2
                      : LucideIcons.maximize2,
                  tooltip: panel.expanded ? '恢复分栏' : '展开工作栏',
                  onPressed: panel.onExpand,
                ),
                SizedBox(width: gap),
              ],
              TapRegion(
                groupId: panel.summaryGroup,
                child: DecoratedBox(
                  decoration: BoxDecoration(
                    color: t.hover,
                    shape: BoxShape.circle,
                  ),
                  child: RwIconButton(
                    icon: LucideIcons.panelRight,
                    tooltip: '收起工作栏',
                    onPressed: panel.onClose,
                    size: 19,
                    color: t.text,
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

/// The overlay keeps its final bounds through both directions. A second tap
/// reverses the current movement rather than opening another menu route.
class _TabMenu extends StatefulWidget {
  const _TabMenu({required this.canBrowse, required this.open});
  final bool canBrowse;
  final ValueChanged<WorkspaceTab> open;

  @override
  State<_TabMenu> createState() => _TabMenuState();
}

class _TabMenuState extends State<_TabMenu>
    with SingleTickerProviderStateMixin {
  final _menu = MenuController();
  final _button = FocusNode(), _first = FocusNode();
  late final _progress = AnimationController(vsync: this);
  VoidCallback? _hide;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (!_still(context)) return;
    _progress.value = _hide == null && _menu.isOpen ? 1 : 0;
    _finish();
  }

  @override
  void dispose() {
    _button.dispose();
    _first.dispose();
    _progress.dispose();
    super.dispose();
  }

  void _finish() {
    final hide = _hide;
    _hide = null;
    hide?.call();
  }

  void _show(Offset? _, VoidCallback show) {
    if (!_menu.isOpen) show();
    if (_hide != null) setState(() => _hide = null);
    // A reversal reuses the overlay, so autofocus alone would not run again.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _menu.isOpen && _hide == null) _first.requestFocus();
    });
    if (_still(context)) {
      _progress.value = 1;
    } else {
      _progress.animateTo(
        1,
        duration: context.rw.fast,
        curve: RwTokens.quickCurve,
      );
    }
  }

  void _close(VoidCallback hide) {
    if (_hide != null) return;
    if (_still(context) || _progress.value == 0) {
      _progress.value = 0;
      hide();
      return;
    }
    setState(() => _hide = hide);
    _progress
        .animateBack(0, duration: context.rw.exit, curve: RwTokens.quickCurve)
        .whenComplete(_finish);
  }

  Widget _overlay(BuildContext context, RawMenuOverlayInfo info) {
    final t = context.rw;
    final width = math.min(178.0, math.max(1.0, info.overlaySize.width - 16));
    final left = info.anchorRect.left.clamp(
      8.0,
      math.max(8.0, info.overlaySize.width - width - 8),
    );
    final top = info.anchorRect.bottom + 5;
    final options = WorkspaceTab.values.where(
      (tab) => tab != WorkspaceTab.files || widget.canBrowse,
    );
    return Positioned(
      left: left.toDouble(),
      top: top,
      width: width,
      child: TapRegion(
        groupId: info.tapRegionGroupId,
        child: IgnorePointer(
          ignoring: _hide != null,
          child: ExcludeFocus(
            excluding: _hide != null,
            child: _Travel(
              progress: _progress,
              from: const Offset(0, -4),
              child: FocusScope(
                onKeyEvent: (node, event) {
                  if (event is! KeyDownEvent) return KeyEventResult.ignored;
                  if (event.logicalKey == LogicalKeyboardKey.escape) {
                    _menu.close();
                    _button.requestFocus();
                    return KeyEventResult.handled;
                  }
                  if (event.logicalKey == LogicalKeyboardKey.arrowDown ||
                      event.logicalKey == LogicalKeyboardKey.arrowUp) {
                    if (event.logicalKey == LogicalKeyboardKey.arrowDown) {
                      FocusManager.instance.primaryFocus?.nextFocus();
                    } else {
                      FocusManager.instance.primaryFocus?.previousFocus();
                    }
                    return KeyEventResult.handled;
                  }
                  return KeyEventResult.ignored;
                },
                child: Container(
                  constraints: BoxConstraints(
                    maxHeight: math.max(
                      0.0,
                      info.overlaySize.height -
                          top -
                          8 -
                          MediaQuery.viewInsetsOf(context).bottom,
                    ),
                  ),
                  decoration: BoxDecoration(
                    color: t.l3,
                    borderRadius: BorderRadius.circular(RwTokens.medium),
                    border: Border.all(color: t.border),
                    boxShadow: [
                      BoxShadow(
                        color: t.border,
                        blurRadius: 16,
                        offset: const Offset(0, 4),
                      ),
                    ],
                  ),
                  child: RwScrollView(
                    padding: const EdgeInsets.all(5),
                    child: Column(
                      mainAxisSize: MainAxisSize.min,
                      children: [
                        for (final kind in options)
                          RwAction(
                            focusNode: kind == options.first ? _first : null,
                            scale: false,
                            ripple: false,
                            onPressed: () {
                              if (_hide != null) return;
                              _menu.close();
                              widget.open(kind);
                            },
                            child: Container(
                              constraints: BoxConstraints(minHeight: t.menuRow),
                              padding: const EdgeInsets.symmetric(
                                horizontal: 10,
                              ),
                              child: Row(
                                children: [
                                  Icon(kind.icon, size: 17, color: t.secondary),
                                  const SizedBox(width: 9),
                                  Expanded(
                                    child: Text(
                                      kind == WorkspaceTab.files
                                          ? '文件'
                                          : kind.title,
                                      style: TextStyle(
                                        color: t.text,
                                        fontSize: t.uiSize,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                      ],
                    ),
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
  Widget build(BuildContext context) => RawMenuAnchor(
    controller: _menu,
    childFocusNode: _button,
    onOpenRequested: _show,
    onCloseRequested: _close,
    overlayBuilder: _overlay,
    builder: (_, controller, _) => RwIconButton(
      focusNode: _button,
      icon: LucideIcons.plus,
      tooltip: '新建标签页',
      size: 18,
      onPressed: () => controller.isOpen && _hide == null
          ? controller.close()
          : controller.open(),
    ),
  );
}
