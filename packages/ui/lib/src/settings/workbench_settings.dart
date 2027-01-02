import 'dart:math' as math;
import 'package:flutter/services.dart'
    show KeyDownEvent, LogicalKeyboardKey, HardwareKeyboard;

import '../core/json.dart';
import '../design/components.dart';
import 'actions.dart';
import 'appearance.dart';
import 'controls.dart';
import 'diagnostics.dart';
import 'pages.dart';
import 'pairing.dart';
import 'settings_data.dart';

class WorkbenchSettings extends StatefulWidget {
  const WorkbenchSettings({
    super.key,
    required this.data,
    required this.onBack,
    required this.onAction,
    this.initialPage = 'general',
    this.onPageChanged,
    this.onDiagnostics,
    this.onGroupingChanged,
    this.onExit,
    this.desktop = false,
    this.visible = true,
    this.canPair = true,
    this.onImportTheme,
    this.onExportTheme,
    this.sidebarWidth,
    this.searchFocusNode,
  });
  final SettingsData data;
  final VoidCallback onBack;
  final SettingsAction onAction;
  final String initialPage;
  final ValueChanged<String>? onPageChanged, onDiagnostics;
  final Future<void> Function(String)? onGroupingChanged, onExportTheme;
  final Future<String?> Function()? onImportTheme;
  final Future<void> Function()? onExit;
  final bool desktop, visible, canPair;
  final double? sidebarWidth;
  final FocusNode? searchFocusNode;
  @override
  State<WorkbenchSettings> createState() => WorkbenchSettingsState();
}

class WorkbenchSettingsState extends State<WorkbenchSettings> {
  final _search = TextEditingController();
  final _focus = FocusNode();
  final _menuFocus = <String, FocusNode>{};
  final _rowKeys = <String, GlobalKey>{};
  final _scroll = PageStorageBucket();
  final _results = RwScrollController();
  final _headings = <String, FocusNode>{};
  FocusNode _heading(String id) =>
      _headings.putIfAbsent(id, () => FocusNode(skipTraversal: true));
  FocusNode get _input => widget.searchFocusNode ?? _focus;
  SettingsData get data => widget.data;
  late String _page = widget.initialPage.isEmpty
      ? 'general'
      : widget.initialPage;
  String? _previousPage;

  late bool _detail = _page != 'general';
  String _query = '', _failure = '', _returnId = '';
  String? _diagnostic;
  bool _compact = false, _saving = false, _exiting = false;
  int _generation = 0;
  String get page => _detail ? _page : '';

  void _selectPage(String id) {
    if (_page == id) return;
    _previousPage = _compact ? null : _page;
    _page = id;
  }

  @override
  void didUpdateWidget(WorkbenchSettings old) {
    super.didUpdateWidget(old);
    if (old.initialPage != widget.initialPage && widget.initialPage != page) {
      _detail = widget.initialPage.isNotEmpty;
      _selectPage(_detail ? widget.initialPage : 'general');
      _failure = '';
    }
    if (old.data.instance != data.instance) {
      _generation++;
      _exiting = _saving = false;
      _failure = '';
    }
  }

  @override
  void dispose() {
    _search.dispose();
    _focus.dispose();
    for (final node in _headings.values) {
      node.dispose();
    }
    _results.dispose();
    for (final f in _menuFocus.values) {
      f.dispose();
    }
    super.dispose();
  }

  void _after(VoidCallback callback) =>
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) callback();
      });
  void focusSearch() {
    if (_compact && _detail) navigate('');
    _after(() {
      _input.requestFocus();
      _search.selection = TextSelection(
        baseOffset: 0,
        extentOffset: _search.text.length,
      );
    });
  }

  void navigate(String id) {
    setState(() {
      _detail = id.isNotEmpty;
      if (_detail || !_compact) _selectPage(_detail ? id : 'general');
      _failure = '';
      _diagnostic = null;
    });
    _after(() {
      if (_compact && _detail) _heading(_page).requestFocus();
      if (!_detail) {
        final node = _menuFocus[_returnId];
        if (node?.context != null) {
          node!.requestFocus();
        } else {
          _input.requestFocus();
        }
      }
    });
  }

  bool back() {
    if (_diagnostic != null) {
      setState(() => _diagnostic = null);
      return true;
    }
    if (_detail && _compact) {
      navigate('');
      widget.onPageChanged?.call('');
      return true;
    }
    return false;
  }

  GlobalKey _rowKey(String id) =>
      _rowKeys.putIfAbsent(id, () => GlobalKey(debugLabel: id));
  String _id(SettingsHit hit) => hit.page.id + '-' + (hit.item?.id ?? '');
  void _activate(SettingsHit hit) {
    final id = hit.page.id;
    final changed = page != id;
    _returnId = _id(hit);
    navigate(id);
    if (changed) widget.onPageChanged?.call(id);
    _after(() {
      if (_page != id) return;
      final item = hit.item;
      if (item == null) {
        if (_query.isNotEmpty || _compact) _heading(id).requestFocus();
        return;
      }
      final row = _rowKey(item.id).currentContext;
      if (row != null) {
        Focus.maybeOf(row, scopeOk: false)?.requestFocus();
        Scrollable.ensureVisible(row, alignment: .5);
      }
    });
  }

  void _open(String tab) {
    if (widget.onDiagnostics != null) {
      widget.onDiagnostics!(tab);
      return;
    }
    setState(() => _diagnostic = tab);
  }

  Future<bool> _save(Json patch) async {
    if (_saving) return false;
    final generation = _generation;
    setState(() {
      _saving = true;
      _failure = '';
    });
    try {
      if (patch.containsKey('grouping') && widget.onGroupingChanged != null) {
        await widget.onGroupingChanged!(string(patch['grouping']));
      } else {
        await invoke(widget.onAction, 'preferences', patch);
      }
      return true;
    } catch (_) {
      if (mounted && _generation == generation)
        setState(() => _failure = '未能保存偏好，已保留原设置。请重试。');
      return false;
    } finally {
      if (mounted && _generation == generation) setState(() => _saving = false);
    }
  }

  Future<void> _exit() async {
    if (_exiting || widget.onExit == null) return;
    final generation = _generation;
    setState(() {
      _exiting = true;
      _failure = '';
    });
    try {
      await widget.onExit!();
    } catch (e) {
      if (mounted && _generation == generation && errorCode(e) != 'cancelled') {
        setState(() => _failure = '未能确认退出，请检查本机服务。');
      }
    } finally {
      if (mounted && _generation == generation)
        setState(() => _exiting = false);
    }
  }

  Widget _navigation(List<SettingsPageInfo> pages) {
    final t = context.rw;
    final short = MediaQuery.sizeOf(context).height <= 440;
    final hits = searchPages(pages, _query);
    final nodes = [
      _input,
      ...hits.map((hit) => _menuFocus.putIfAbsent(_id(hit), () => FocusNode())),
    ];
    void filter() {
      if (!_search.value.composing.isCollapsed) return;
      final value = _search.text.trim();
      if (_query == value) return;
      setState(() => _query = value);
      if (_results.hasClients) _results.jumpTo(0);
    }

    return ColoredBox(
      color: t.l1,
      child: Padding(
        padding: EdgeInsets.only(top: short ? 0 : 10, left: 12),
        child: Focus(
          canRequestFocus: false,
          onKeyEvent: (_, event) {
            if (event is! KeyDownEvent || !_search.value.composing.isCollapsed)
              return KeyEventResult.ignored;
            final key = event.logicalKey;
            if (key == LogicalKeyboardKey.escape && _search.text.isNotEmpty) {
              _search.clear();
              filter();
              _input.requestFocus();
              return KeyEventResult.handled;
            }
            if (key == LogicalKeyboardKey.arrowUp ||
                key == LogicalKeyboardKey.arrowDown) {
              final i = nodes.indexWhere((n) => n.hasFocus);
              final next = i + (key == LogicalKeyboardKey.arrowDown ? 1 : -1);
              if (i >= 0 && next >= 0 && next < nodes.length)
                nodes[next].requestFocus();
              return KeyEventResult.handled;
            }
            return KeyEventResult.ignored;
          },
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SizedBox(
                height: math.max(_compact ? 42 : 36, t.menuRow),
                child: QuietButton(
                  '返回工作台',
                  widget.onBack,
                  icon: LucideIcons.chevronLeft,
                  compact: false,
                ),
              ),
              Container(
                margin: EdgeInsets.fromLTRB(
                  0,
                  short
                      ? 4
                      : _compact
                      ? 8
                      : 14,
                  12,
                  short ? 9 : 16,
                ),
                height: math.max(_compact ? 42 : 36, t.menuRow + 2),
                child: RwScrollArea(
                  builder: (wheel) => TextField(
                    scrollController: wheel,
                    autofillHints: null,
                    controller: _search,
                    focusNode: _input,
                    onChanged: (_) => filter(),
                    onSubmitted: (_) {
                      if (_query.isNotEmpty && hits.isNotEmpty)
                        _activate(hits.first);
                    },
                    textInputAction: TextInputAction.search,
                    autocorrect: false,
                    maxLength: 120,
                    cursorColor: t.accentBright,
                    style: settingsText(
                      context,
                      size: _compact ? math.max(16, t.uiSize) : t.uiSize,
                    ),
                    decoration: InputDecoration(
                      hintText: '搜索设置',
                      hintStyle: TextStyle(color: t.muted),
                      counterText: '',
                      filled: true,
                      fillColor: t.l1,
                      isDense: true,
                      contentPadding: const EdgeInsets.symmetric(vertical: 6),
                      enabledBorder: OutlineInputBorder(
                        borderSide: BorderSide(color: t.border2),
                        borderRadius: BorderRadius.circular(12),
                      ),
                      focusedBorder: OutlineInputBorder(
                        borderSide: BorderSide(color: t.accentBright),
                        borderRadius: BorderRadius.circular(12),
                      ),
                      prefixIconConstraints: BoxConstraints(
                        minWidth: 34,
                        minHeight: _compact ? 42 : 36,
                      ),
                      prefixIcon: Icon(
                        LucideIcons.search,
                        size: 16,
                        color: t.muted,
                      ),
                      suffixIcon: _query.isEmpty
                          ? null
                          : RwIconButton(
                              icon: LucideIcons.x,
                              tooltip: '清空搜索',
                              onPressed: () {
                                _search.clear();
                                filter();
                                _input.requestFocus();
                              },
                            ),
                    ),
                  ),
                ),
              ),
              Expanded(
                child: Semantics(
                  label: _query.isEmpty ? '设置导航' : '${hits.length} 项结果',
                  liveRegion: _query.isNotEmpty,
                  child: SingleChildScrollView(
                    primary: false,
                    controller: _results,
                    padding: const EdgeInsets.only(right: 15, bottom: 20),
                    child: Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        if (hits.isEmpty)
                          const Padding(
                            padding: EdgeInsets.all(10),
                            child: Detail('没有匹配的设置'),
                          ),
                        for (final (i, hit) in hits.indexed) ...[
                          if (_query.isEmpty &&
                              (i == 0 || hits[i - 1].page.app != hit.page.app))
                            Padding(
                              padding: EdgeInsets.fromLTRB(
                                10,
                                i == 0 ? 0 : 22,
                                10,
                                7,
                              ),
                              child: Text(
                                hit.page.app ? '应用' : '工作台',
                                style: settingsText(
                                  context,
                                  size: t.uiSize - 1,
                                  color: t.muted,
                                  weight: FontWeight.w500,
                                ),
                              ),
                            ),
                          _menuItem(hit, nodes[i + 1]),
                        ],
                      ],
                    ),
                  ),
                ),
              ),
            ],
          ),
        ),
      ),
    );
  }

  Widget _menuItem(SettingsHit hit, FocusNode node) {
    final t = context.rw;
    final selected = _query.isEmpty && hit.page.id == _page;
    return RwAction(
      key: ValueKey(_id(hit)),
      focusNode: node,
      onPressed: () => _activate(hit),
      selected: selected,
      foreground: selected ? t.accentBright : t.text,
      ripple: false,
      scale: false,
      child: Container(
        constraints: BoxConstraints(
          minHeight: _compact ? math.max(42, t.menuRow) : t.menuRow,
        ),
        padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 5),
        child: Row(
          children: [
            Icon(hit.page.icon, size: 17),
            const SizedBox(width: 9),
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  Text(
                    hit.item?.label ?? hit.page.title,
                    style: TextStyle(
                      fontWeight: selected ? FontWeight.w500 : FontWeight.w400,
                    ),
                  ),
                  if (hit.item != null) Detail(hit.page.title),
                ],
              ),
            ),
            if (_compact && _query.isEmpty)
              const Icon(LucideIcons.chevronRight, size: 15),
          ],
        ),
      ),
    );
  }

  Widget _simple(SettingSpec row) {
    final t = context.rw;
    final control = switch (row.id) {
      'grouping' => Choice(
        row.label,
        groupings,
        data.grouping,
        _saving ? null : (value) => _save({'grouping': value}),
        width: t.uiSize * 13,
      ),
      'closeBehavior' => Choice(
        row.label,
        closeBehaviors,
        data.closeBehavior,
        _saving ? null : (value) => _save({'closeBehavior': value}),
      ),
      'agentCompletionNotification' => Choice(
        row.label,
        agentCompletionNotifications,
        data.agentCompletionNotification,
        _saving ? null : (value) => _save({row.id: value}),
      ),
      'files' => QuietButton(
        '${data.files.length} 个文件',
        () => _open('files'),
        trailing: LucideIcons.chevronRight,
      ),
      'diagnostics' => QuietButton(
        data.summary,
        () => _open('overview'),
        trailing: LucideIcons.chevronRight,
      ),
      'exit' => RwButton(
        label: _exiting ? '正在退出…' : '退出',
        danger: true,
        onPressed: _exiting ? null : _exit,
      ),
      _ => Wrap(
        spacing: 5,
        runSpacing: 4,
        alignment: WrapAlignment.end,
        children: [
          for (final key in row.keys)
            Container(
              constraints: const BoxConstraints(minWidth: 26),
              padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 3),
              decoration: BoxDecoration(
                color: t.l1,
                border: Border.all(color: t.border),
                borderRadius: BorderRadius.circular(7),
              ),
              child: Text(
                key,
                textAlign: TextAlign.center,
                style: TextStyle(fontSize: t.uiSize - 1),
              ),
            ),
        ],
      ),
    };
    return SettingRow(
      row.label,
      row.note,
      control,
      narrowStack:
          row.id == 'grouping' || row.id == 'agentCompletionNotification',
    );
  }

  Widget _anchor(SettingSpec row, Widget child) => Focus(
    skipTraversal: true,
    child: Builder(
      key: _rowKey(row.id),
      builder: (ctx) {
        final focused = Focus.of(ctx).hasPrimaryFocus;
        return DecoratedBox(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(8),
            border: focused ? Border.all(color: ctx.rw.accentBright) : null,
          ),
          child: child,
        );
      },
    ),
  );

  Widget _content(SettingsPageInfo info) {
    final custom = info.pane;
    if (custom != null) return custom(info, data, widget.onAction, _anchor);
    switch (info.id) {
      case 'appearance':
        return AppearancePane(
          data: data,
          active: widget.visible && info.id == _page && (!_compact || _detail),
          page: info,
          anchor: _anchor,
          save: _save,
          saving: _saving,
          onImport: widget.onImportTheme,
          onExport: widget.onExportTheme,
        );
      case 'pairing':
        return PairingPane(
          data: data,
          page: info,
          anchor: _anchor,
          onAction: widget.onAction,
        );
      default:
        return Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            for (final entry in info.groups.entries)
              Section(entry.key, [
                for (final row in entry.value) _anchor(row, _simple(row)),
              ]),
          ],
        );
    }
  }

  Widget _body(SettingsPageInfo info) {
    final t = context.rw;
    final height = MediaQuery.sizeOf(context).height;
    return Container(
      color: t.l0,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (_compact)
            Padding(
              padding: const EdgeInsets.fromLTRB(10, 6, 10, 4),
              child: Align(
                alignment: Alignment.centerLeft,
                child: SizedBox(
                  height: 42,
                  child: Semantics(
                    label: '返回设置菜单',
                    child: QuietButton(
                      '设置',
                      back,
                      icon: LucideIcons.chevronLeft,
                      compact: false,
                    ),
                  ),
                ),
              ),
            ),
          if (_failure.isNotEmpty)
            Padding(
              padding: const EdgeInsets.all(10),
              child: Detail(_failure, error: true, live: true),
            ),
          Expanded(
            child: LayoutBuilder(
              builder: (context, b) {
                final margin = (b.maxWidth - 792 - 6) / 2;
                final pad = math.max(
                  margin,
                  (b.maxWidth * .05).clamp(20, 52).toDouble(),
                );
                return RwScrollView(
                  key: PageStorageKey(info.id),
                  padding: EdgeInsets.fromLTRB(
                    pad,
                    _compact ? 10 : (height * .04).clamp(26, 52),
                    pad + 6,
                    56,
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      Focus(
                        focusNode: _heading(info.id),
                        child: Semantics(
                          header: true,
                          child: Text(
                            info.title,
                            style: TextStyle(
                              fontSize: t.uiSize + 10,
                              fontWeight: FontWeight.w600,
                              height: 1.35,
                            ),
                          ),
                        ),
                      ),
                      const SizedBox(height: 6),
                      Text(
                        info.description,
                        style: TextStyle(color: t.secondary),
                      ),
                      _content(info),
                    ],
                  ),
                );
              },
            ),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final platform = Theme.of(context).platform;
    final pages = pagesFor(
      data,
      desktop: widget.desktop,
      canExit: widget.onExit != null,
      pairing: widget.canPair,
      apple: platform == TargetPlatform.macOS || platform == TargetPlatform.iOS,
    );
    final info = pages.where((p) => p.id == _page).firstOrNull ?? pages.first;
    if (info.id != _page) {
      _detail = false;
      _previousPage = null;
      _page = info.id;
    }
    final direction = RwSwitchDirection.between(
      pages.indexWhere((p) => p.id == _previousPage),
      pages.indexOf(info),
    );
    final t = context.rw;
    return PopScope(
      canPop: !widget.visible,
      onPopInvokedWithResult: (popped, _) {
        if (!popped && widget.visible && !back()) widget.onBack();
      },
      child: Focus(
        autofocus: widget.visible,
        skipTraversal: true,
        onKeyEvent: (_, event) {
          if (event is! KeyDownEvent || !widget.visible)
            return KeyEventResult.ignored;
          final keyboard = HardwareKeyboard.instance;
          if (event.logicalKey == LogicalKeyboardKey.keyK &&
              (keyboard.isControlPressed || keyboard.isMetaPressed)) {
            focusSearch();
            return KeyEventResult.handled;
          }
          if (event.logicalKey == LogicalKeyboardKey.escape &&
              _search.value.composing.isCollapsed) {
            if (!back()) widget.onBack();
            return KeyEventResult.handled;
          }
          return KeyEventResult.ignored;
        },
        child: Material(
          animationDuration: Duration.zero,
          color: t.l0,
          child: DefaultTextStyle(
            style: settingsText(context),
            child: SafeArea(
              child: PageStorage(
                bucket: _scroll,
                child: LayoutBuilder(
                  builder: (context, b) {
                    _compact = b.maxWidth <= 780;
                    final left = _compact
                        ? 0.0
                        : (widget.sidebarWidth ??
                                  (88 + b.maxWidth * .15).round().clamp(
                                        264,
                                        336,
                                      ) +
                                      math.max(0, t.bodySize - 15) * 10)
                              .clamp(224, 320)
                              .toDouble();
                    final menu = !_compact || !_detail;
                    return Stack(
                      fit: StackFit.expand,
                      children: [
                        Positioned(
                          left: 0,
                          width: _compact ? b.maxWidth : left,
                          top: 0,
                          bottom: 0,
                          child: SidePanel(
                            shown: menu,
                            compact: _compact,
                            child: _navigation(pages),
                          ),
                        ),
                        if (!_compact)
                          Positioned(
                            left: left,
                            width: 1,
                            top: 0,
                            bottom: 0,
                            child: ColoredBox(
                              color: widget.desktop && !t.highContrast
                                  ? t.l1
                                  : t.border,
                            ),
                          ),
                        for (final section in pages)
                          if (section.id != 'pairing' ||
                              (widget.visible &&
                                  _diagnostic == null &&
                                  info.id == section.id &&
                                  (!_compact || _detail)))
                            Positioned(
                              key: ValueKey((data.instance, section.id)),
                              left: _compact ? 0 : left + 1,
                              right: 0,
                              top: 0,
                              bottom: 0,
                              child: RwPanelSlot<String>(
                                switchDirection: _compact ? null : direction,
                                value:
                                    info.id == section.id &&
                                        (!_compact || _detail)
                                    ? section.id
                                    : null,
                                builder: (_, _) => RwPaneSurface(
                                  joined: widget.desktop && !_compact,
                                  child: _body(section),
                                ),
                              ),
                            ),
                        RwPanelSlot<String>(
                          value: _diagnostic,
                          builder: (tab, _) => DiagnosticsDrawer(
                            data: data,
                            initialTab: tab,
                            handleBack: false,
                            onManageAgents: data.management != null
                                ? () {
                                    navigate('agents');
                                    widget.onPageChanged?.call('agents');
                                  }
                                : null,
                            onClose: back,
                          ),
                        ),
                      ],
                    );
                  },
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}
