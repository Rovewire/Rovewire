import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'package:flutter/services.dart' show LogicalKeyboardKey;
import '../catalog/catalog.dart';
import '../core/channel.dart';
import '../core/directory.dart';
import '../core/drafts.dart';
import '../core/identity.dart';
import '../core/json.dart';
import '../core/platform.dart';
import '../core/session.dart';
import '../core/storage.dart';
import '../design/components.dart';
import '../design/overlay.dart';
import '../files/preview.dart';
import '../more/more.dart';
import '../settings/actions.dart' show invoke;
import '../settings/settings.dart';
import '../workspace/workspace.dart';
import 'commands.dart';
import 'runtime.dart';
import 'session_pane.dart';
import 'start.dart';

part 'navigation.dart';
part 'pages.dart';

class Workbench extends StatefulWidget {
  const Workbench({super.key, required this.runtime, this.desktopBar});
  final WorkbenchRuntime runtime;
  final DesktopBar? desktopBar;
  @override
  State<Workbench> createState() => _WorkbenchState();
}

class _WorkbenchState extends State<Workbench> with WidgetsBindingObserver {
  WorkbenchRuntime get runtime => widget.runtime;
  SessionController get s => runtime.sessions;
  DirectoryController get directory => runtime.directory;
  ClientPreferences get prefs => runtime.preferences;
  CatalogData get catalog => runtime.catalog.value;
  bool get desktop => widget.desktopBar != null;
  GlobalKey<SessionPaneState> _pane = GlobalKey<SessionPaneState>();
  final _settings = GlobalKey<WorkbenchSettingsState>();
  final _keyTarget = FocusNode(debugLabel: 'Workbench shortcuts');
  final _expand = FocusNode(debugLabel: 'Expand sidebar');
  final _collapse = FocusNode(debugLabel: 'Collapse sidebar');
  WeakReference<FocusNode>? _detailsOrigin;
  final _sidebar = GlobalKey<CatalogSidebarState>();
  ({int selection, RwSwitchDirection direction})? _sessionSwitch;
  final _panelGroup = Object();
  final _opening = ValueNotifier<({int selection, bool holding})?>(null);
  Timer? _handoff;
  Json? _recent;
  int _recentAction = 0;
  bool _narrow = false,
      _more = false,
      _list = true,
      _hidden = false,
      _focused = true,
      _moving = false;
  String? _page, _diagnostics, _dismissed, _notice;
  int _action = 0, _lastSelection = 0;
  bool _monitorTasks = true;
  bool _pickingDirectory = false;
  bool _layoutChanged = false;
  Json _sidebarLayout = const {};
  double? _sidebarWidth;
  final _past = <_Visit>[], _future = <_Visit>[];
  _Visit _place = const _Visit();
  StreamSubscription<List<PickedFile>>? _incoming;
  RwSwitchDirection? get _sessionDirection =>
      !_narrow && _sessionSwitch?.selection == s.selection
      ? _sessionSwitch?.direction
      : null;
  bool get _guided =>
      runtime.localAgents != null &&
      _dismissed != directory.instance &&
      directory.online &&
      object(directory.status['connections'])['showOnboarding'] == true;
  @override
  void initState() {
    super.initState();
    WidgetsBinding.instance.addObserver(this);
    s.addListener(_selectionChanged);
    _incoming = runtime.platform.incomingFiles?.listen(
      _receive,
      onError: _report,
    );
    unawaited(_preferences());
  }

  void _receive(List<PickedFile> items) {
    if (!mounted ||
        items.isEmpty ||
        _guided ||
        _more ||
        _page != null ||
        _diagnostics != null ||
        !_focused ||
        (_narrow && _list) ||
        ModalRoute.isCurrentOf(context) != true ||
        !s.writable ||
        !s.online ||
        s.selecting ||
        _pane.currentState?.canReceive != true)
      return;
    unawaited(
      _guard(() async {
        await runtime.files.pick(items);
      }),
    );
  }

  Future<void> _preferences() async {
    try {
      final data = await runtime.records.read('layout-v1');
      if (!mounted || _layoutChanged || data.isEmpty) return;
      setState(() {
        _sidebarLayout = object(data['sidebar']);
        _hidden = data['collapsed'] == true;
        if (data['width'] is num)
          _sidebarWidth = (data['width'] as num).toDouble().clamp(224, 480);
      });
    } on ClientFailure {
      /* the record warning remains visible */
    }
  }

  void _selectionChanged() {
    final next = s.selecting ? s.selection : null;
    if (_opening.value?.selection != next) {
      _handoff?.cancel();
      final hold = next != null && _pane.currentState?.canHold == true;
      _opening.value = next == null ? null : (selection: next, holding: hold);
      if (next != null && hold) {
        _handoff = Timer(const Duration(milliseconds: 160), () {
          if (mounted && s.selecting && s.selection == next) {
            _opening.value = (selection: next, holding: false);
          }
        });
      }
    }
    if (s.current == null && !s.selecting && _lastSelection != 0) {
      setState(() => _lastSelection = 0);
      return;
    }
    if (s.selection == _lastSelection || s.current == null) return;
    final updateCommands =
        _lastSelection == 0 || _past.isEmpty || _future.isNotEmpty;
    _lastSelection = s.selection;
    _pane = GlobalKey<SessionPaneState>();
    if (_page == null && !_more && !_moving) {
      _visit(_Visit(target: s.activeTarget));
      if (updateCommands || _list) {
        setState(() => _list = false);
      }
    }
  }

  @override
  void dispose() {
    WidgetsBinding.instance.removeObserver(this);
    unawaited(_incoming?.cancel());
    _keyTarget.dispose();
    _expand.dispose();
    _collapse.dispose();
    s.removeListener(_selectionChanged);
    _handoff?.cancel();
    _opening.dispose();
    super.dispose();
  }

  @override
  void didChangeAppLifecycleState(AppLifecycleState state) {
    final next = state == AppLifecycleState.resumed;
    if (mounted && next != _focused) setState(() => _focused = next);
  }

  void _modify(VoidCallback action) {
    if (mounted) setState(action);
  }

  void _report(Object error) {
    _modify(
      () => _notice = error is ClientFailure ? error.message : '操作未完成，请重试。',
    );
  }

  Future<void> _guard(Future<void> Function() action) async {
    try {
      await action();
    } catch (error) {
      _report(error);
    }
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: directory,
    builder: (context, child) => LayoutBuilder(
      builder: (ctx, box) {
        final t = context.rw;
        _narrow = box.maxWidth <= 780;
        final visible = _narrow ? _list : !_hidden;
        final standard =
            (88 + box.maxWidth * .15).round().clamp(264, 336) +
            math.max(0.0, t.bodySize - 15) * 10;
        final width = _narrow
            ? box.maxWidth
            : (_sidebarWidth ?? standard.toDouble())
                  .clamp(224.0, math.min(480, box.maxWidth - 480))
                  .toDouble();
        final actions = _commands(visible);
        final hasDetails = _page != null || _diagnostics != null;
        final startList = _narrow && _list;
        final covered = hasDetails || _guided;
        final showGuide = !hasDetails && _guided;
        final monitorTasks =
            _focused &&
            !_guided &&
            ((_page == null && !_more && !startList && _diagnostics == null) ||
                _diagnostics == 'files');
        if (_monitorTasks != monitorTasks) {
          _monitorTasks = monitorTasks;
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (mounted && _monitorTasks == monitorTasks) {
              runtime.tasks.visibility(monitorTasks);
            }
          });
        }
        return CallbackShortcuts(
          bindings: _keys(actions),
          child: Focus(
            focusNode: _keyTarget,
            autofocus: true,
            child: Scaffold(
              backgroundColor: t.l0,
              body: _canvas(
                child: Column(
                  children: [
                    if (widget.desktopBar != null)
                      DecoratedBox(
                        position: DecorationPosition.foreground,
                        decoration: BoxDecoration(
                          color: showGuide ? t.scrim : null,
                        ),
                        child: widget.desktopBar!(context, actions),
                      ),
                    _noticeArea(),
                    Expanded(
                      child: Stack(
                        fit: StackFit.expand,
                        children: [
                          SidePanel(
                            shown: _page == null,
                            child: ExcludeSemantics(
                              excluding: covered,
                              child: ExcludeFocus(
                                excluding: covered,
                                child: TickerMode(
                                  enabled: !covered,
                                  child: Stack(
                                    fit: StackFit.expand,
                                    children: [
                                      if (!startList || s.current != null)
                                        Positioned.fill(
                                          left: visible && !_narrow ? width : 0,
                                          child: SidePanel(
                                            shown: !startList,
                                            enter: _narrow,
                                            compact: _narrow,
                                            child: PopScope(
                                              canPop:
                                                  !_narrow ||
                                                  startList ||
                                                  _page != null ||
                                                  _diagnostics != null,
                                              onPopInvokedWithResult:
                                                  (didPop, _) {
                                                    if (!didPop &&
                                                        !startList &&
                                                        _page == null &&
                                                        _diagnostics == null)
                                                      _backToList();
                                                  },
                                              child: ListenableBuilder(
                                                listenable: Listenable.merge([
                                                  runtime.catalog,
                                                  _opening,
                                                ]),
                                                builder: (_, _) =>
                                                    RwPaneSurface(
                                                      joined:
                                                          desktop &&
                                                          visible &&
                                                          !_narrow,
                                                      child: _content(
                                                        visible,
                                                        _narrow
                                                            ? box.maxWidth
                                                            : box.maxWidth -
                                                                  width,
                                                      ),
                                                    ),
                                              ),
                                            ),
                                          ),
                                        ),
                                      Positioned(
                                        key: const ValueKey('sidebar-slot'),
                                        top: 0,
                                        bottom: 0,
                                        left: 0,
                                        width: width,
                                        child: SidePanel(
                                          shown: visible,
                                          compact: _narrow,
                                          child: ValueListenableBuilder(
                                            valueListenable: runtime.catalog,
                                            builder: (_, data, _) =>
                                                CatalogSidebar(
                                                  key: _sidebar,
                                                  moreSelected: _more,
                                                  data: data,
                                                  selectedKey: data.activeKey,
                                                  initialPreferences:
                                                      _sidebarLayout,
                                                  grouping:
                                                      prefs.value['grouping']
                                                          is String
                                                      ? string(
                                                          prefs
                                                              .value['grouping'],
                                                        )
                                                      : null,
                                                  desktop: desktop,
                                                  canCollapse: !_narrow,
                                                  collapseFocus: _collapse,
                                                  panelGroup: _panelGroup,
                                                  onSelect: _openFromSidebar,
                                                  onAction: _catalogAction,
                                                  onCreate: _create,
                                                  onSearch: _search,
                                                  onNew: _new,
                                                ),
                                          ),
                                        ),
                                      ),
                                    ],
                                  ),
                                ),
                              ),
                            ),
                          ),
                          if (visible && !_narrow && !hasDetails)
                            Positioned(
                              left: width - 3,
                              width: 6,
                              top: 0,
                              bottom: 0,
                              child: TapRegion(
                                groupId: _panelGroup,
                                child: _Divider(
                                  onResize: (delta) => _modify(
                                    () => _sidebarWidth = (width + delta)
                                        .clamp(
                                          224,
                                          math.min(480, box.maxWidth - 480),
                                        )
                                        .toDouble(),
                                  ),
                                  onSave: _saveLayout,
                                  onReset: () {
                                    _modify(() => _sidebarWidth = null);
                                    _saveLayout();
                                  },
                                ),
                              ),
                            ),
                          RwPanelSlot<String>(
                            key: ValueKey(('settings', directory.instance)),
                            value: _page,
                            builder: (page, shown) => ExcludeFocus(
                              excluding: _diagnostics != null,
                              child: ExcludeSemantics(
                                excluding: _diagnostics != null,
                                child: _settingsPage(width, page, shown),
                              ),
                            ),
                          ),
                          if (showGuide)
                            ModalBarrier(dismissible: false, color: t.scrim),
                          RwPanelSlot<String>(
                            key: ValueKey(('guide', directory.instance)),
                            value: showGuide ? directory.instance : null,
                            vertical: true,
                            builder: (_, _) => _onboarding(),
                          ),
                          RwPanelSlot<String>(
                            key: ValueKey((
                              'diagnostics',
                              directory.instance,
                              s.selection,
                            )),
                            value: _diagnostics,
                            builder: _diagnosticPanel,
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ),
        );
      },
    ),
  );

  Widget _noticeArea() => ListenableBuilder(
    listenable: Listenable.merge([s, runtime.records.warning]),
    builder: (ctx, _) {
      final reconnecting =
          !directory.online &&
          directory.instance.isNotEmpty &&
          (directory.phase == ConnectionPhase.offline ||
              directory.phase == ConnectionPhase.opening);
      final problem = reconnecting
          ? '正在重连'
          : (runtime.records.warning.value ?? _notice ?? s.message);
      if (problem == null || s.pending && problem == s.message)
        return const SizedBox.shrink();
      final t = ctx.rw;
      return ColoredBox(
        color: t.accentSoft,
        child: Padding(
          padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 3),
          child: Row(
            children: [
              Icon(LucideIcons.info, color: t.accentBright, size: 15),
              const SizedBox(width: 9),
              Expanded(
                child: Semantics(
                  liveRegion: true,
                  child: Text(
                    problem,
                    maxLines: 3,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(fontSize: t.uiSize, color: t.text),
                  ),
                ),
              ),
              if (!reconnecting)
                RwIconButton(
                  icon: LucideIcons.x,
                  tooltip: '关闭提示',
                  extent: 28,
                  onPressed: () {
                    if (runtime.records.warning.value != null) {
                      runtime.records.warning.value = null;
                    } else if (_notice != null) {
                      setState(() => _notice = null);
                    } else {
                      s.clearMessage();
                    }
                  },
                ),
            ],
          ),
        ),
      );
    },
  );

  // Scaffold animates its default foreground even when the app theme
  // changes immediately. Use the same frame as the canvas and sidebar.
  Widget _canvas({required Widget child}) => SafeArea(
    child: DefaultTextStyle(
      style: Theme.of(context).textTheme.bodyMedium!,
      child: child,
    ),
  );

  Widget _content(bool sidebar, double panelSpace) {
    if (_more) {
      return MorePane(
        key: ValueKey((directory.instance, catalog.controllerOnly)),
        features: MorePane.localFeatures(
          directory.api,
          controllerOnly: catalog.controllerOnly,
        ),
        onBack: _closeMore,
        onExpand: !sidebar && !desktop && !_narrow ? _backToList : null,
      );
    }
    final recent = _recent;
    if (recent != null &&
        _recentAction == _action &&
        recent['revision'] == object(directory.status['lan'])['revision'] &&
        (s.selecting || recent['offline'] == true)) {
      final rows = objects(recent['rows']);
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              RwIconButton(
                icon: LucideIcons.arrowLeft,
                tooltip: '返回',
                onPressed: () {
                  _modify(() {
                    _recent = null;
                    _list = true;
                  });
                },
              ),
              Expanded(
                child: Text(
                  string(recent['title'], '近期对话'),
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                ),
              ),
            ],
          ),
          Expanded(
            child: ListView.builder(
              reverse: true,
              padding: const EdgeInsets.all(20),
              itemCount: rows.length,
              itemBuilder: (_, i) {
                final row = rows[rows.length - i - 1];
                return Padding(
                  padding: const EdgeInsets.only(bottom: 18),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.start,
                    children: [
                      Text(
                        row['kind'] == 'user' ? '你' : 'Agent',
                        style: TextStyle(color: context.rw.secondary),
                      ),
                      SelectableText(string(row['text'])),
                    ],
                  ),
                );
              },
            ),
          ),
          Padding(
            padding: const EdgeInsets.all(12),
            child: Text(
              recent['offline'] == true ? '无法获取最新历史' : '数据同步中',
              textAlign: TextAlign.center,
            ),
          ),
        ],
      );
    }
    final active = s.current;
    final showSidebar = (!sidebar && !desktop) || _narrow;
    final holding =
        s.selecting &&
        _opening.value?.holding == true &&
        _pane.currentState?.canHold == true;
    if (s.selecting && !holding) {
      return SessionSurface(
        direction: _sessionDirection,
        holding: false,
        revision: s.selection,
        child: OpeningSession(
          runtime: runtime,
          compact: _narrow,
          switching: _lastSelection != 0,
          onBack: showSidebar ? _backToList : null,
          backFocus: _expand,
          panelGroup: _panelGroup,
        ),
      );
    }
    if (holding || active != null && s.online) {
      return SessionSurface(
        direction: _sessionDirection,
        holding: holding,
        revision: _lastSelection,
        child: SessionPane(
          key: _pane,
          runtime: runtime,
          selection: _lastSelection,
          onBack: showSidebar ? _backToList : null,
          backFocus: _expand,
          panelSpace: panelSpace,
          panelGroup: _panelGroup,
          compact: _narrow,
          onSettings: _openSettings,
          onDiagnostics: _inspect,
          settingsData: _data,
          openLink: _external,
          onError: _report,
          visible:
              !holding &&
              !(_narrow && _list) &&
              _page == null &&
              _diagnostics == null &&
              !_guided &&
              _focused,
        ),
      );
    }
    return Column(
      children: [
        if (showSidebar)
          Align(
            alignment: Alignment.centerLeft,
            child: Padding(
              padding: const EdgeInsets.fromLTRB(10, 8, 10, 0),
              child: RwIconButton(
                icon: _narrow ? LucideIcons.chevronLeft : LucideIcons.panelLeft,
                tooltip: _narrow ? '返回会话列表' : '展开侧栏',
                focusNode: _expand,
                onPressed: _backToList,
              ),
            ),
          ),
        Expanded(
          child: StartPage(
            runtime: runtime,
            data: catalog,
            onBegin: _begin,
            onSettings: () => _openSettings(
              catalog.controllerOnly
                  ? 'pairing'
                  : catalog.needsAgent
                  ? 'agents'
                  : 'workspaces',
            ),
            onDiagnostics: () => _inspect('overview'),
          ),
        ),
      ],
    );
  }
}

class _Divider extends StatelessWidget {
  const _Divider({
    required this.onResize,
    required this.onSave,
    required this.onReset,
  });
  final ValueChanged<double> onResize;
  final VoidCallback onSave, onReset;
  @override
  Widget build(BuildContext context) => MouseRegion(
    cursor: SystemMouseCursors.resizeColumn,
    child: GestureDetector(
      behavior: HitTestBehavior.opaque,
      onDoubleTap: onReset,
      onHorizontalDragUpdate: (d) => onResize(d.delta.dx),
      onHorizontalDragEnd: (_) => onSave(),
    ),
  );
}
