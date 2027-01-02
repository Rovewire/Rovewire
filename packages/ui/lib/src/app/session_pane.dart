import 'dart:async';
import 'dart:math' as math;
import 'package:flutter/rendering.dart' show RenderProxyBox;
import 'package:flutter/services.dart' show LogicalKeyboardKey;
import '../composer/composer.dart';
import '../core/background.dart';
import '../core/channel.dart';
import '../core/drafts.dart';
import '../core/identity.dart';
import '../core/json.dart';
import '../core/session.dart';
import '../design/components.dart';
import '../design/overlay.dart';
import '../files/preview.dart';
import '../settings/settings.dart';
import '../timeline/timeline.dart';
import '../workspace/workspace.dart';
import 'runtime.dart';

part 'session_header.dart';
part 'session_summary.dart';
part 'outgoing.dart';

/// Keep the outgoing pane inert for the short hand-off animation.
class SessionSurface extends StatelessWidget {
  const SessionSurface({
    super.key,
    required this.holding,
    this.direction,
    required this.revision,
    required this.child,
  });
  final bool holding;
  final RwSwitchDirection? direction;
  final int revision;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final reduced = t.reducedMotion || MediaQuery.disableAnimationsOf(context);
    final travel = direction?.incoming ?? const Offset(10, 0);
    return ClipRect(
      child: TweenAnimationBuilder<Offset>(
        key: ValueKey(revision),
        tween: Tween(
          begin: reduced ? Offset.zero : travel,
          end: holding && !reduced ? travel * -.65 : Offset.zero,
        ),
        duration: reduced
            ? Duration.zero
            : holding
            ? t.fast
            : t.panel,
        curve: RwTokens.quickCurve,
        builder: (context, offset, child) => _sessionPaint(
          Offset(offset.dx, 0),
          _TranscriptShift(dy: offset.dy, child: child!),
        ),
        child: AbsorbPointer(
          absorbing: holding,
          child: ExcludeSemantics(
            excluding: holding,
            child: ExcludeFocus(
              excluding: holding,
              child: TickerMode(
                enabled: !holding,
                child: RepaintBoundary(child: child),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

// The outgoing pane has its tickers disabled. Drive the transcript from
// the surface clock so the header, composer and tools all stay in place.
class _TranscriptShift extends InheritedWidget {
  const _TranscriptShift({required this.dy, required super.child});
  final double dy;

  @override
  bool updateShouldNotify(_TranscriptShift old) => dy != old.dy;
}

Widget _sessionPaint(Offset offset, Widget child) => Transform.translate(
  offset: offset,
  child: Opacity(opacity: 1 - .4 * offset.distance / 10, child: child),
);

class _TranscriptPaint extends StatelessWidget {
  const _TranscriptPaint({required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final shift = context
        .dependOnInheritedWidgetOfExactType<_TranscriptShift>();
    return _sessionPaint(
      Offset(0, shift?.dy ?? 0),
      RepaintBoundary(child: child),
    );
  }
}

/// A directory selection has no editor, grants or live session yet. Render
/// the layout now, and let the admitted snapshot install the actual editor.
class OpeningSession extends StatelessWidget {
  const OpeningSession({
    super.key,
    required this.runtime,
    required this.compact,
    required this.switching,
    this.onBack,
    this.backFocus,
    required this.panelGroup,
  });

  final WorkbenchRuntime runtime;
  final bool compact, switching;
  final VoidCallback? onBack;
  final FocusNode? backFocus;
  final Object panelGroup;

  @override
  Widget build(BuildContext context) {
    final s = runtime.sessions;
    final dir = runtime.directory;
    final target = s.openingTarget;
    final trusted = target != null && dir.allowed(target);
    final row = trusted ? dir.rowFor(target) : null;
    final space = trusted ? dir.spaceFor(target) : null;
    final agent = trusted ? runtime.catalog.value.agents[target.host] : null;
    return Column(
      children: [
        _SessionHeaderLayout(
          title: string(row?['title'], '新会话'),
          agent: agent?.label ?? (trusted ? target.host : ''),
          host: agent?.remote == true ? agent!.deviceName : '本机',
          directory: string(space?['label'], string(space?['name'], '工作区')),
          compact: compact,
          navigation: _navigation(
            context,
            compact,
            panelGroup,
            backFocus,
            onBack,
          ),
        ),
        Expanded(
          child: Center(
            child: ValueListenableBuilder<String?>(
              valueListenable: s.historyProgress,
              builder: (context, cursor, _) => Text(
                cursor == null
                    ? (switching ? '正在切换会话…' : '正在打开会话…')
                    : '正在载入历史 · 已读取 $cursor 条',
                style: TextStyle(
                  color: context.rw.secondary,
                  fontSize: context.rw.uiSize,
                ),
              ),
            ),
          ),
        ),
        PendingComposer(
          readOnly: trusted && !dir.allowed(target, write: true),
          locked: row?['occupancy'] == 'external_locked',
        ),
      ],
    );
  }
}

Widget? _navigation(
  BuildContext context,
  bool compact,
  Object panelGroup,
  FocusNode? focus,
  VoidCallback? onBack,
) {
  if (onBack == null) return null;
  return TapRegion(
    groupId: panelGroup,
    child: RwIconButton(
      icon: compact ? LucideIcons.chevronLeft : LucideIcons.panelLeft,
      tooltip: compact ? '返回会话列表' : '展开侧栏',
      focusNode: focus,
      onPressed: onBack,
      extent: compact && MediaQuery.sizeOf(context).width >= 360 ? 40 : 36,
      size: 18,
    ),
  );
}

class SessionPane extends StatefulWidget {
  const SessionPane({
    super.key,
    required this.runtime,
    required this.selection,
    required this.compact,
    this.onBack,
    this.backFocus,
    required this.panelGroup,
    required this.panelSpace,
    required this.onSettings,
    required this.onDiagnostics,
    required this.settingsData,
    required this.openLink,
    required this.onError,
    required this.visible,
  });
  final WorkbenchRuntime runtime;
  final int selection;
  final bool compact, visible;
  final VoidCallback? onBack;
  final FocusNode? backFocus;
  final Object panelGroup;
  final double panelSpace;
  final VoidCallback onSettings;
  final ValueChanged<String> onDiagnostics;
  final SettingsData Function() settingsData;
  final Future<void> Function(Uri) openLink;
  final ValueChanged<Object> onError;
  @override
  State<SessionPane> createState() => SessionPaneState();
}

class SessionPaneState extends State<SessionPane> {
  WorkbenchRuntime get runtime => widget.runtime;
  SessionController get s => runtime.sessions;
  final _scroll = RwScrollController(keepScrollOffset: false);
  final _reader = TimelineController();
  final _composerKey = GlobalKey<ConversationComposerState>();
  final _focus = FocusNode();
  late final EditorRecord _draft;
  late final TextEditingController _input;
  BackgroundTasks get _tasks => runtime.tasks;
  SessionSnapshot? _projected;
  Widget? _surface;
  bool get canHold {
    final target = _projected?.target;
    final directory = runtime.directory;
    return mounted &&
        s.selecting &&
        !s.replacingBinding &&
        target != null &&
        _surface != null &&
        directory.allowed(target, write: !target.readOnly) &&
        target.localKey(directory.status) == _draft.scope &&
        directory.rowFor(target)?['sessionId'] == target.sessionId &&
        directory.rowFor(target)?['boundKey'] == target.key;
  }

  TimelineData? _timeline;
  Json? _projectedTasks;
  late ComposerData _composer;
  WorkspaceTab? _tab;
  bool _closingTool = false;
  bool? _summary;
  bool _floatingSummary = false;
  bool _renderSummary = false, _closingSummary = false;
  final _summaryButton = FocusNode(debugLabel: 'Session summary');
  final _summaryFocus = FocusNode(debugLabel: 'Summary content');
  WeakReference<FocusNode>? _summaryOrigin;
  String? _inspection;
  bool _toolCoversComposer = false;
  bool get canReceive => _active && widget.visible && !_toolCoversComposer;
  bool _expand = false, _restoring = false;
  bool get _active => mounted && widget.selection == s.selection && s.online;
  @override
  void initState() {
    super.initState();
    _draft = s.editor!;
    _input = TextEditingController.fromValue(
      TextEditingValue(
        text: _draft.text,
        selection: TextSelection.collapsed(
          offset: _draft.cursor < 0
              ? _draft.text.length
              : _draft.cursor.clamp(0, _draft.text.length),
        ),
      ),
    );
    _reader.restoreBookmark(_draft.bookmark);
    _input.addListener(_edit);
    s.addListener(_readBack);
  }

  void _edit() {
    if (!_active || _restoring) return;
    s.editors.edit(_draft, _input.text, _input.selection.extentOffset);
  }

  void _readBack() {
    if (!_active) {
      // Drop the platform editing value while the connection is still
      // attached. The saved editor belongs to the previous binding.
      if (_focus.hasFocus) {
        _input.clear();
        _focus.unfocus();
      }
      return;
    }
    if (_draft.text == _input.text || !_input.value.composing.isCollapsed)
      return;
    final text = _draft.text;
    // Readbacks can arrive while controller listeners are being notified.
    scheduleMicrotask(() {
      if (!_active ||
          text != _draft.text ||
          _input.text == text ||
          !_input.value.composing.isCollapsed)
        return;
      _restoring = true;
      _input.value = TextEditingValue(
        text: text,
        selection: TextSelection.collapsed(offset: text.length),
      );
      _restoring = false;
    });
  }

  void _savePosition(Json value) => s.editors.rememberBookmark(_draft, value);

  @override
  void dispose() {
    s.removeListener(_readBack);
    _savePosition(_reader.readBookmark());
    _reader.dispose();
    _scroll.dispose();
    _input.dispose();
    _focus.dispose();
    _summaryButton.dispose();
    _summaryFocus.dispose();
    super.dispose();
  }

  void search() {
    if (!_active) return;
    _closeSummary();
    _closeWorkspace();
    _returnToChat();
    _reader.openSearch();
  }

  void _returnToChat() {
    if (_inspection != null) setState(() => _inspection = null);
  }

  void showSummary() => _openSummary();
  void dismissSummary() => _closeSummary(restoreFocus: true);

  void _updateSummary(bool open) {
    setState(() {
      // Closing a transient card over the file tree must not change the
      // preference for the docked rail that preceded it.
      if (_tab == null || _closingTool) {
        _summary = open;
      } else {
        _floatingSummary = open;
      }
      _closingSummary = !open;
    });
  }

  void _summaryHidden() {
    if (mounted && _closingSummary) setState(() => _closingSummary = false);
  }

  void _inspect(String tab) {
    if (tab == 'activity') {
      showSummary();
    } else if (tab == 'session' || tab == 'overview') {
      setState(() => _inspection = tab);
    } else {
      widget.onDiagnostics(tab);
    }
  }

  bool closeTool() {
    if (_renderSummary && !_closingSummary) {
      _closeSummary();
      return true;
    }
    if (_tab == null || _closingTool) {
      final open = _inspection != null;
      _returnToChat();
      return open;
    }
    _closeWorkspace();
    return true;
  }

  void _closeWorkspace() {
    if (_tab == null || _closingTool) return;
    setState(() => _closingTool = true);
  }

  void _workspaceHidden() {
    if (!mounted || !_closingTool) return;
    setState(() {
      _tab = null;
      _floatingSummary = false;
      _expand = _closingTool = false;
    });
  }

  void openTool(WorkspaceTab next) {
    if (!_active) return;
    setState(() {
      if (_tab == null || _closingTool) {
        _floatingSummary = _renderSummary && !_closingSummary;
      }
      _tab = next;
      _closingTool = false;
      _expand = false;
    });
  }

  void locate(WorkspaceLocation point) {
    if (!_active) return;
    _closeSummary();
    _closeWorkspace();
    _returnToChat();
    if (point.destination == 'interaction' || point.destination == 'queue') {
      _focus.requestFocus();
      return;
    }
    if (point.destination.isNotEmpty) {
      _inspect(point.destination);
      return;
    }
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_active) return;
      if (point.seq.isNotEmpty) {
        _reader.locateEvent(seq: point.seq, fileIndex: point.fileIndex);
      } else if (!_reader.locateMessage(cursor: point.cursor)) {
        _reader.locateEvent(cursor: point.cursor);
      }
    });
  }

  void _quote(String text) {
    if (!_active || text.trim().isEmpty) return;
    final quote = text.split('\n').map((line) => '> $line').join('\n');
    final combined = [
      if (_input.text.isNotEmpty) _input.text,
      quote,
      '',
    ].join('\n');
    _input.value = TextEditingValue(
      text: combined,
      selection: TextSelection.collapsed(offset: combined.length),
    );
    _focus.requestFocus();
  }

  Future<void> _link(String value) async {
    final url = Uri.tryParse(value);
    if (url == null ||
        !const {'http', 'https'}.contains(url.scheme) ||
        url.host.isEmpty ||
        url.userInfo.isNotEmpty)
      return;
    if (!_active) return;
    try {
      await widget.openLink(url);
    } catch (e) {
      if (_active) widget.onError(e);
    }
  }

  Future<Json> _action(String op, Json payload) =>
      s.action(op, payload, version: widget.selection);
  void _preview(Json item) {
    if (!_active) return;
    unawaited(showFile(context, runtime.files, item, widget.selection));
  }

  Future<void> _removeSteer(String id) async {
    try {
      await _action('queue', {
        'action': 'remove',
        'itemId': id,
        'queueRevision': s.current?.value['queueRevision'],
      });
    } on ClientFailure {
      /* reported by the session */
    }
  }

  TimelineData _transcript(String label) {
    // Keep the previous view inert during hand-off. Never project another
    // session's data into the outgoing selection.
    if (_active) {
      final current = s.current!;
      if (!current.sameContent(_projected) ||
          _projectedTasks != _tasks.value ||
          _timeline?.agentLabel != label) {
        _timeline = TimelineData.fromSnapshot(
          current.value,
          instance: runtime.directory.instance,
          bindingReady: true,
          agentLabel: label,
          previous: _timeline,
          backgroundTasks: _tasks.value,
        );
        _projected = current;
        _projectedTasks = _tasks.value;
      }
    }
    return _timeline!;
  }

  @override
  Widget build(BuildContext context) => ListenableBuilder(
    listenable: Listenable.merge([s.controlChanges, _tasks, runtime.files]),
    builder: (context, _) {
      if (!_active) return canHold ? _surface! : const SizedBox.shrink();
      final session = s.current!, v = session.value, d = runtime.directory;
      final space = d.spaceFor(session.target) ?? const <String, dynamic>{};
      final catalog = runtime.catalog.value;
      final agent = catalog.agents[session.target.host];
      final selected = catalog.activeRow;
      final title =
          selected != null &&
              selected.key == session.key &&
              selected.title == session.title
          ? selected.displayTitle
          : session.title;
      final label = agent?.label ?? session.target.host;
      _composer = ComposerData.fromSnapshot(v);
      final access = space['canBrowseFiles'] == true;
      final binding = _composer.binding;
      final copies = s.outgoing;
      return _surface = LayoutBuilder(
        builder: (ctx, box) {
          final hasTool = _tab != null;
          final open = hasTool && !_closingTool;
          // Right panels are sized against the same split layout whether or not
          // the catalog is visible. Only the transcript takes the extra space.
          final spaceForPanels = math.min(box.maxWidth, widget.panelSpace);
          final full = hasTool && (_expand || spaceForPanels < 832);
          final cover = full && open;
          _toolCoversComposer = cover;
          final toolWidth = !hasTool
              ? 0.0
              : full
              ? box.maxWidth
              : math.min(
                  spaceForPanels - 480,
                  (spaceForPanels * .56).roundToDouble().clamp(548.0, 1120.0),
                );
          final fitsRail = !widget.compact && spaceForPanels >= 540 + 244;
          final canDock = fitsRail && !open;
          final viewport = MediaQuery.sizeOf(ctx);
          final rail = fitsRail
              ? math.min(
                  spaceForPanels - 540,
                  (viewport.width * .186).roundToDouble().clamp(260.0, 340.0),
                )
              : 0.0;
          final normal =
              _summary ??
              (fitsRail &&
                  WorkspaceData.suggestsSummary(session, _tasks.value));
          final summary = open ? !full && _floatingSummary : normal;
          if (cover) _closingSummary = false;
          final leaveCard =
              _closingTool && _floatingSummary && !normal && !full;
          _renderSummary = !cover && (summary || _closingSummary || leaveCard);
          final exchange =
              hasTool && !full && fitsRail && normal && _floatingSummary;
          final model = hasTool || _renderSummary
              ? WorkspaceData.fromSnapshot(
                  v,
                  space,
                  status: d.status,
                  online: s.online,
                  backgroundTasks: _tasks.value,
                  inbox: runtime.files.inbox,
                )
              : null;
          void openFiles() =>
              openTool(access ? WorkspaceTab.files : WorkspaceTab.context);
          void dismiss() => _closeSummary(restoreFocus: true);
          // Keep the catalog reachable when a tool covers the chat header.
          final compact = widget.compact;
          final navigation = _navigation(
            ctx,
            compact,
            widget.panelGroup,
            widget.backFocus,
            widget.onBack,
          );
          final conversation = Column(
            children: [
              SessionHeader(
                title: title,
                agent: label,
                host: agent?.remote == true ? agent!.deviceName : '本机',
                directory: string(space['label'], string(space['name'], '工作区')),
                compact: widget.compact,
                navigation: cover ? null : navigation,
                panelOpen: open,
                summaryDocked: summary && canDock,
                summaryOpen: summary,
                summaryFocus: _summaryButton,
                panelGroup: widget.panelGroup,
                status: s.cancelling
                    ? '正在停止'
                    : _composer.pendingCount > 0
                    ? '待处理'
                    : session.running
                    ? '运行中'
                    : '',
                onTasks: summary ? dismiss : showSummary,
                onFiles: openFiles,
                onInspect: _inspect,
                onSettings: widget.onSettings,
                onSearch: search,
                session: session,
                onAction: _action,
                onError: widget.onError,
              ),
              Expanded(
                child: Stack(
                  fit: StackFit.expand,
                  children: [
                    SidePanel(
                      shown: _inspection == null,
                      child: ExcludeFocus(
                        excluding: _inspection != null,
                        child: TickerMode(
                          enabled: _inspection == null,
                          child: _TranscriptPaint(
                            child: ListenableBuilder(
                              listenable: s,
                              builder: (_, _) => ConversationTimeline(
                                data: _transcript(label),
                                outgoing: copies.isEmpty
                                    ? null
                                    : _Outgoing(
                                        copies: copies,
                                        onCopy:
                                            runtime.platform.writeClipboard ==
                                                null
                                            ? null
                                            : (value) async {
                                                if (!_active) return;
                                                try {
                                                  await runtime
                                                      .platform
                                                      .writeClipboard!(value);
                                                } catch (e) {
                                                  if (_active)
                                                    widget.onError(e);
                                                }
                                              },
                                      ),
                                controller: _scroll,
                                timelineController: _reader,
                                onBookmarkChanged: _savePosition,
                                onOlder: () => s.older(reportFailure: true),
                                onSeekHistory: s.seekHistory,
                                onContinueHistory: s.continueHistory,
                                loadingOlder: s.loadingOlder,
                                onChanges: (action, body) => _action(
                                  'changes',
                                  {'action': action, ...body},
                                ),
                                onMedia: _preview,
                                onLink: _link,
                                onCopy: runtime.platform.writeClipboard,
                                onQuote: _quote,
                                onSwitchModel:
                                    _composer.canSwitchModel &&
                                        s.writable &&
                                        !s.busy
                                    ? () => _composerKey.currentState
                                          ?.openModelPicker(
                                            expectedBinding: binding,
                                          )
                                    : null,
                                onRemoveSteer: s.writable && !s.busy
                                    ? _removeSteer
                                    : null,
                              ),
                            ),
                          ),
                        ),
                      ),
                    ),
                    RwPanelSlot<String>(
                      value: _inspection,
                      builder: (tab, _) => Column(
                        children: [
                          _InspectionTabs(
                            tab: tab,
                            onChange: (value) =>
                                setState(() => _inspection = value),
                          ),
                          Expanded(
                            child: DiagnosticsDrawer(
                              embedded: true,
                              data: widget.settingsData(),
                              initialTab: tab,
                              onClose: _returnToChat,
                              onRetry: d.refresh,
                              onOpenLink: runtime.platform.openLink == null
                                  ? null
                                  : widget.openLink,
                            ),
                          ),
                        ],
                      ),
                    ),
                  ],
                ),
              ),
              if (s.pending)
                Padding(
                  padding: const EdgeInsets.symmetric(
                    horizontal: 16,
                    vertical: 6,
                  ),
                  child: ConstrainedBox(
                    constraints: BoxConstraints(maxWidth: ctx.rw.readingWidth),
                    child: Row(
                      children: [
                        Expanded(
                          child: Text(
                            '操作结果待核对，请勿重复提交。',
                            style: TextStyle(
                              color: ctx.rw.warn,
                              fontSize: ctx.rw.uiSize,
                            ),
                          ),
                        ),
                        RwButton(
                          label: '核对结果',
                          compact: true,
                          onPressed: s.reconcileWrite,
                        ),
                      ],
                    ),
                  ),
                ),
              if (s.online && s.writable && _draft.inherited.isNotEmpty)
                SingleChildScrollView(
                  scrollDirection: Axis.horizontal,
                  child: Row(
                    children: [
                      for (final entry in _draft.inherited.entries)
                        RwButton(
                          label: '插入草稿 · ${entry.key}',
                          compact: true,
                          onPressed: s.busy
                              ? null
                              : () {
                                  if (!_active || !s.writable || !s.online)
                                    return;
                                  final text = [
                                    if (_input.text.isNotEmpty) _input.text,
                                    entry.value,
                                  ].join('\n');
                                  _input.value = TextEditingValue(
                                    text: text,
                                    selection: TextSelection.collapsed(
                                      offset: text.length,
                                    ),
                                  );
                                  _focus.requestFocus();
                                },
                        ),
                    ],
                  ),
                ),
              ConversationComposer(
                key: _composerKey,
                data: _composer,
                controller: _input,
                focusNode: _focus,
                onAction: _action,
                onAttach: () => runtime.files.pick(),
                attachments: List.unmodifiable(s.attachments),
                onRemoveAttachment: s.removeAttachment,
                onOpenAttachment: (index) {
                  if (index < s.attachments.length)
                    _preview(s.attachments[index]);
                },
                connected:
                    s.online &&
                    (session.target.readOnly ||
                        d.allowed(session.target, write: true)),
                busy: s.busy || runtime.files.uploading,
                recoveryRevision: s.recoveryRevision,
                onRefresh: s.sync,
                agentLabel: label,
              ),
            ],
          );
          final cardTop = math.min(
            box.maxHeight * .28,
            viewport.height <= 420 ? 44.0 : 56.0,
          );
          final activity = !_renderSummary
              ? null
              : workspaceDrawerContexts(
                  data: model!,
                  onAction: _action,
                  onLocate: locate,
                  onMedia: _preview,
                  onDenied: d.refresh,
                ).activity;
          final chat = ExcludeSemantics(
            excluding: cover,
            child: ExcludeFocus(
              excluding: cover,
              child: TickerMode(enabled: !cover, child: conversation),
            ),
          );
          return CallbackShortcuts(
            bindings: {
              if (summary)
                const SingleActivator(LogicalKeyboardKey.escape): dismiss,
            },
            child: SidePanel(
              shown: open,
              enter: true,
              onHidden: _workspaceHidden,
              layout: (progress, panel) {
                final docked = canDock && !leaveCard;
                final fraction = exchange ? 1 - progress : (docked ? 1.0 : 0.0);
                final reserve = exchange
                    ? rail + (toolWidth - rail) * progress
                    : open && !full
                    ? toolWidth
                    : summary && canDock
                    ? rail
                    : 0.0;
                final inset =
                    hasTool && !full && (open || exchange || leaveCard)
                    ? toolWidth
                    : 0.0;
                final width = (box.maxWidth - inset - 20).clamp(0.0, 336.0);
                final top = cardTop * (1 - fraction);
                // Keep the pane's coordinate space stable when the first
                // summary creates a sibling beside the conversation.
                return Semantics(
                  container: true,
                  explicitChildNodes: true,
                  child: Stack(
                    fit: StackFit.expand,
                    children: [
                      Positioned.fill(right: reserve, child: chat),
                      if (hasTool)
                        Positioned(
                          key: const ValueKey('workspace-panel'),
                          right: 0,
                          top: 0,
                          bottom: 0,
                          width: exchange ? toolWidth * progress : toolWidth,
                          child: ClipRect(
                            child: OverflowBox(
                              alignment: Alignment.centerRight,
                              minWidth: toolWidth,
                              maxWidth: toolWidth,
                              child: ColoredBox(
                                color: exchange
                                    ? ctx.rw.l0
                                    : const Color(0x00000000),
                                child: panel,
                              ),
                            ),
                          ),
                        ),
                      if (activity != null)
                        Positioned(
                          key: const ValueKey('session-summary'),
                          right: (inset + 10) * (1 - fraction),
                          width: width + (rail - width) * fraction,
                          top: top,
                          child: ConstrainedBox(
                            constraints: BoxConstraints(
                              maxHeight: math.max(
                                0,
                                box.maxHeight - top - 22 * (1 - fraction),
                              ),
                            ),
                            child: SidePanel(
                              shown: summary,
                              enter: true,
                              vertical: !docked,
                              onHidden: _summaryHidden,
                              child: SessionSummary(
                                docked: docked,
                                dockFraction: fraction,
                                group: widget.panelGroup,
                                focus: _summaryFocus,
                                onClose: dismiss,
                                onOpenPanel: openFiles,
                                onDismiss: _closeSummary,
                                child: activity,
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                );
              },
              child: !hasTool
                  ? const SizedBox.shrink()
                  : WorkspacePanel(
                      data: model!,
                      summaryGroup: widget.panelGroup,
                      leading: cover && !compact ? navigation : null,
                      initialTab: _tab!,
                      expanded: full,
                      onAction: _action,
                      onClose: _closeWorkspace,
                      onExpand: spaceForPanels >= 832
                          ? () => setState(() {
                              _expand = !_expand;
                              _floatingSummary = false;
                            })
                          : null,
                      onCopy: runtime.platform.writeClipboard,
                      onRetry: d.refresh,
                      onMedia: _preview,
                      onLocate: locate,
                    ),
            ),
          );
        },
      );
    },
  );
}
