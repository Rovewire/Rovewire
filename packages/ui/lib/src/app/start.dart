import 'dart:math' as math;
import 'package:flutter/services.dart'
    show HardwareKeyboard, KeyDownEvent, KeyRepeatEvent, LogicalKeyboardKey;
import '../catalog/catalog.dart';
import '../core/channel.dart';
import '../core/drafts.dart';
import '../core/identity.dart';
import '../core/json.dart';
import '../design/components.dart';
import '../design/overlay.dart';
import 'runtime.dart';

typedef StartTurn =
    void Function(String host, String workspaceId, EditorRecord draft);

/// The empty workbench uses the same catalog projection as the new-session
/// dialog. Only combinations negotiated by the connected installation appear.
class StartPage extends StatefulWidget {
  const StartPage({
    super.key,
    required this.runtime,
    required this.data,
    required this.onBegin,
    required this.onSettings,
    required this.onDiagnostics,
  });
  final WorkbenchRuntime runtime;
  final CatalogData data;
  final StartTurn onBegin;
  final VoidCallback onSettings, onDiagnostics;
  @override
  State<StartPage> createState() => _StartPageState();
}

class _StartPageState extends State<StartPage> {
  String? _directory, _host;
  List<CatalogAgent> _agents(CatalogDirectory directory) => widget
      .data
      .agents
      .values
      .where((a) => directory.target(a) != null)
      .toList();
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final d = widget.runtime.directory;
    final data = widget.data;
    final directories = data.directories
        .where((w) => _agents(w).isNotEmpty)
        .toList();
    final selected =
        directories.where((w) => w.key == _directory).firstOrNull ??
        directories.firstOrNull;
    final pickOnSend = selected == null && d.status['connections'] is Json;
    final agents = selected != null
        ? _agents(selected)
        : pickOnSend
        ? data.agents.values
              .where((a) => a.connected && !a.remote && a.ref.isNotEmpty)
              .toList()
        : <CatalogAgent>[];
    final agent =
        agents.where((a) => a.host == _host).firstOrNull ?? agents.firstOrNull;
    final workspace = agent == null
        ? null
        : pickOnSend
        ? ''
        : selected?.target(agent);
    final mount = agent != null && pickOnSend
        ? <String, dynamic>{'host': agent.host, 'hostRef': agent.ref}
        : d.workspaces
              .where(
                (w) =>
                    w['host'] == agent?.host && w['workspaceId'] == workspace,
              )
              .firstOrNull;
    final canStart =
        d.online &&
        agent != null &&
        workspace != null &&
        mount != null &&
        data.canCreate &&
        (pickOnSend ||
            mount['canRead'] == true &&
                mount['canCreate'] == true &&
                SessionTarget(mount).trustedBy(d.status));
    final error = d.problem;
    final restoring = d.restoringAgent();
    final waiting = (!d.online || restoring) && error == null;
    final hostSetup = data.requiresHostSetup;
    return LayoutBuilder(
      builder: (ctx, box) {
        final compact = box.maxWidth < 520;
        final inset = compact ? 16.0 : 32.0;
        final width = math.min(
          t.readingWidth,
          math.max(0.0, box.maxWidth - 2 * inset),
        );
        return RwScrollView(
          child: ConstrainedBox(
            constraints: BoxConstraints(minHeight: box.maxHeight),
            child: Center(
              child: SizedBox(
                width: width,
                child: Padding(
                  padding: const EdgeInsets.symmetric(vertical: 12),
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      Row(
                        mainAxisAlignment: MainAxisAlignment.center,
                        children: [
                          const RovewireMark(width: 34),
                          const SizedBox(width: 10),
                          Flexible(
                            child: Text(
                              'Rovewire',
                              style: TextStyle(
                                color: t.text,
                                fontSize: t.bodySize + 10,
                                fontWeight: FontWeight.w600,
                                height: 1.35,
                                letterSpacing: -.6,
                              ),
                            ),
                          ),
                        ],
                      ),
                      const SizedBox(height: 24),
                      if (canStart) ...[
                        Padding(
                          padding: const EdgeInsets.symmetric(horizontal: 6),
                          child: Row(
                            children: [
                              if (pickOnSend)
                                Flexible(
                                  child: RwAction(
                                    onPressed: widget.onSettings,
                                    child: Padding(
                                      padding: const EdgeInsets.all(6),
                                      child: Text(
                                        '工作区',
                                        style: TextStyle(
                                          color: t.secondary,
                                          fontSize: t.uiSize,
                                        ),
                                      ),
                                    ),
                                  ),
                                )
                              else
                                Flexible(
                                  child: AnchorMenu(
                                    label: '选择工作区',
                                    width: 270,
                                    choices: () => [
                                      for (final w in directories)
                                        choice(
                                          w.label,
                                          () => setState(
                                            () => _directory = w.key,
                                          ),
                                          selected: w == selected,
                                          icon: LucideIcons.folder,
                                        ),
                                    ],
                                    child: _Label(
                                      text: selected!.displayName,
                                      leading: Icon(
                                        LucideIcons.folder,
                                        size: 15,
                                        color: t.secondary,
                                      ),
                                    ),
                                  ),
                                ),
                              const SizedBox(width: 4),
                              Flexible(
                                child: AnchorMenu(
                                  label: '选择 Agent',
                                  choices: () => [
                                    for (final a in agents)
                                      choice(
                                        a.label,
                                        () => setState(() => _host = a.host),
                                        leading: AgentBadge(
                                          a.label,
                                          size: 17,
                                          avatar: false,
                                        ),
                                        selected: a == agent,
                                      ),
                                  ],
                                  child: _Label(
                                    text: agent.label,
                                    leading: AgentBadge(
                                      agent.label,
                                      size: 17,
                                      avatar: false,
                                    ),
                                  ),
                                ),
                              ),
                            ],
                          ),
                        ),
                        const SizedBox(height: 6),
                        _NewEditor(
                          key: ValueKey(
                            SessionTarget(mount).localKey(d.status),
                          ),
                          runtime: widget.runtime,
                          target: SessionTarget(mount),
                          onBegin: (record) =>
                              widget.onBegin(agent.host, workspace, record),
                        ),
                      ] else ...[
                        Text(
                          error ??
                              (restoring
                                  ? '正在恢复 Agent 连接…'
                                  : waiting
                                  ? '正在连接本机服务…'
                                  : data.controllerOnly
                                  ? data.remoteNotice
                                  : hostSetup
                                  ? '请在服务端配置 Agent，再刷新会话目录。'
                                  : data.needsAgent
                                  ? '连接本机 Agent 后即可开始会话。'
                                  : '添加可用工作区后即可开始会话。'),
                          textAlign: TextAlign.center,
                          style: TextStyle(
                            color: t.secondary,
                            fontSize: t.uiSize,
                          ),
                        ),
                        const SizedBox(height: 14),
                        Wrap(
                          alignment: WrapAlignment.center,
                          spacing: 8,
                          runSpacing: 8,
                          children: [
                            if (!waiting)
                              RwButton(
                                label: !d.online
                                    ? '重试'
                                    : hostSetup
                                    ? '刷新会话目录'
                                    : data.controllerOnly
                                    ? '配对与连接'
                                    : '打开设置',
                                primary: true,
                                onPressed: d.online && !hostSetup
                                    ? widget.onSettings
                                    : d.retry,
                              ),
                            RwButton(
                              label: '连接诊断',
                              icon: LucideIcons.activity,
                              onPressed: widget.onDiagnostics,
                            ),
                          ],
                        ),
                      ],
                    ],
                  ),
                ),
              ),
            ),
          ),
        );
      },
    );
  }
}

class _Label extends StatelessWidget {
  const _Label({required this.leading, required this.text});
  final Widget leading;
  final String text;
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 6),
    child: Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        leading,
        const SizedBox(width: 6),
        Flexible(
          child: Text(
            text,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: TextStyle(
              fontSize: context.rw.uiSize,
              height: 1.5,
              fontWeight: FontWeight.w500,
            ),
          ),
        ),
        const SizedBox(width: 6),
        Icon(LucideIcons.chevronDown, size: 12, color: context.rw.secondary),
      ],
    ),
  );
}

class _NewEditor extends StatefulWidget {
  const _NewEditor({
    super.key,
    required this.runtime,
    required this.target,
    required this.onBegin,
  });
  final WorkbenchRuntime runtime;
  final SessionTarget target;
  final ValueChanged<EditorRecord> onBegin;
  @override
  State<_NewEditor> createState() => _NewEditorState();
}

class _NewEditorState extends State<_NewEditor> {
  final _controller = TextEditingController();
  final _focus = FocusNode();
  EditorRecord? _draft;
  bool _failed = false;
  @override
  void initState() {
    super.initState();
    _load();
  }

  Future<void> _load() async {
    final r = widget.runtime;
    try {
      final draft = await r.sessions.editors.open(
        'start/${widget.target.localKey(r.directory.status)}',
      );
      if (!mounted) return;
      setState(() {
        _draft = draft;
        _controller.value = TextEditingValue(
          text: draft.text,
          selection: TextSelection.collapsed(
            offset: draft.cursor < 0
                ? draft.text.length
                : draft.cursor.clamp(0, draft.text.length),
          ),
        );
        _controller.addListener(_update);
      });
    } on ClientFailure {
      if (mounted) setState(() => _failed = true);
    }
  }

  void _update() {
    widget.runtime.sessions.editors.edit(
      _draft!,
      _controller.text,
      _controller.selection.extentOffset,
    );
  }

  void _send() {
    final value = _controller.value;
    if (_draft != null &&
        value.text.trim().isNotEmpty &&
        value.composing.isCollapsed)
      widget.onBegin(_draft!);
  }

  @override
  void dispose() {
    _controller.dispose();
    _focus.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return DecoratedBox(
      decoration: BoxDecoration(
        color: t.composer,
        borderRadius: BorderRadius.circular(18),
        border: t.highContrast ? Border.all(color: t.secondary) : null,
      ),
      child: Padding(
        padding: const EdgeInsets.fromLTRB(16, 12, 12, 10),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          children: [
            Focus(
              onKeyEvent: (_, e) {
                if (e.logicalKey != LogicalKeyboardKey.enter &&
                    e.logicalKey != LogicalKeyboardKey.numpadEnter)
                  return KeyEventResult.ignored;
                final keyboard = HardwareKeyboard.instance;
                if (keyboard.isShiftPressed ||
                    !_controller.value.composing.isCollapsed)
                  return KeyEventResult.ignored;
                if (e is KeyDownEvent) _send();
                return e is KeyDownEvent || e is KeyRepeatEvent
                    ? KeyEventResult.handled
                    : KeyEventResult.ignored;
              },
              child: RwScrollArea(
                builder: (wheel) => TextField(
                  scrollController: wheel,
                  autofillHints: null,
                  key: const ValueKey('new-message'),
                  controller: _controller,
                  focusNode: _focus,
                  enabled: _draft != null,
                  minLines: 2,
                  maxLines: 6,
                  keyboardType: TextInputType.multiline,
                  textInputAction: TextInputAction.newline,
                  style: TextStyle(
                    fontSize: t.bodySize,
                    height: 1.55,
                    color: t.text,
                  ),
                  decoration: InputDecoration.collapsed(
                    hintText: _failed
                        ? '暂时无法读取本机草稿'
                        : widget.target.workspaceId.isEmpty
                        ? '输入消息，发送时选择工作目录'
                        : '输入消息，Enter 发送，Shift + Enter 换行',
                    hintStyle: TextStyle(
                      color: t.secondary,
                      fontSize: t.bodySize,
                      height: 1.55,
                    ),
                  ),
                ),
              ),
            ),
            const SizedBox(height: 8),
            Align(
              alignment: Alignment.centerRight,
              child: ValueListenableBuilder(
                valueListenable: _controller,
                builder: (context, value, _) {
                  final ready =
                      _draft != null &&
                      value.text.trim().isNotEmpty &&
                      value.composing.isCollapsed;
                  return Semantics(
                    label: '发送',
                    child: RwAction(
                      radius: 18,
                      background: ready
                          ? t.accent
                          : t.accent.withValues(alpha: .42),
                      foreground: t.accentInk,
                      onPressed: ready ? _send : null,
                      child: SizedBox.square(
                        dimension: 36,
                        child: Icon(
                          LucideIcons.arrowUp,
                          size: 20,
                          color: t.accentInk,
                        ),
                      ),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}
