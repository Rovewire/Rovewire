part of 'session_pane.dart';

class _InspectionTabs extends StatelessWidget {
  const _InspectionTabs({required this.tab, required this.onChange});
  final String tab;
  final ValueChanged<String?> onChange;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Container(
      width: double.infinity,
      padding: const EdgeInsets.symmetric(horizontal: 18),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: t.border)),
      ),
      child: Wrap(
        spacing: 25,
        children: [
          for (final item in const <String?, String>{
            null: '对话',
            'overview': '宿主',
            'session': '协议与时序',
          }.entries)
            RwAction(
              selected: tab == item.key,
              background: Colors.transparent,
              onPressed: () => onChange(item.key),
              child: Container(
                padding: const EdgeInsets.fromLTRB(2, 8, 2, 6),
                decoration: BoxDecoration(
                  border: Border(
                    bottom: BorderSide(
                      color: tab == item.key
                          ? t.accentBright
                          : Colors.transparent,
                      width: 2,
                    ),
                  ),
                ),
                child: Text(
                  item.value,
                  style: TextStyle(
                    fontSize: t.uiSize,
                    height: 1.4,
                    color: tab == item.key ? t.accentBright : t.secondary,
                    fontWeight: tab == item.key
                        ? FontWeight.w600
                        : FontWeight.w400,
                  ),
                ),
              ),
            ),
        ],
      ),
    );
  }
}

class SessionHeader extends StatelessWidget {
  const SessionHeader({
    super.key,
    required this.title,
    required this.agent,
    required this.host,
    required this.directory,
    required this.compact,
    this.navigation,
    required this.panelOpen,
    required this.summaryDocked,
    required this.summaryOpen,
    required this.summaryFocus,
    required this.panelGroup,
    required this.status,
    required this.onTasks,
    required this.onFiles,
    required this.onInspect,
    required this.onSettings,
    required this.onSearch,
    required this.session,
    required this.onAction,
    required this.onError,
  });
  final String title, agent, host, directory, status;
  final bool compact, panelOpen;
  final bool summaryDocked, summaryOpen;
  final FocusNode summaryFocus;
  final Object panelGroup;
  final SessionSnapshot session;
  final Widget? navigation;
  final VoidCallback onTasks, onFiles, onSettings, onSearch;
  final ValueChanged<String> onInspect;
  final ValueChanged<Object> onError;
  final Future<Json> Function(String, Json) onAction;

  Future<void> _manage(BuildContext context, String op, String label) async {
    var text = op == 'rename' ? session.title : '';
    final result = await showSheet<Json>(
      context,
      title: label,
      builder: (ctx) => StatefulBuilder(
        builder: (ctx, update) {
          final t = ctx.rw;
          return Column(
            mainAxisSize: MainAxisSize.min,
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              Text(switch (op) {
                'rename' => '输入新的会话名称。',
                'archive' => '将“$title”移入归档？',
                _ => '在此工作台继续“$title”？',
              }, style: TextStyle(color: t.secondary, fontSize: t.uiSize)),
              if (op == 'rename') ...[
                const SizedBox(height: 12),
                DecoratedBox(
                  decoration: BoxDecoration(
                    color: t.l2,
                    border: Border.all(color: t.border2),
                    borderRadius: BorderRadius.circular(10),
                  ),
                  child: Padding(
                    padding: const EdgeInsets.all(10),
                    child: RwScrollArea(
                      builder: (wheel) => TextFormField(
                        scrollController: wheel,
                        autofillHints: null,
                        initialValue: text,
                        autofocus: true,
                        onChanged: (value) => update(() => text = value),
                        decoration: const InputDecoration.collapsed(
                          hintText: '会话名称',
                        ),
                      ),
                    ),
                  ),
                ),
              ],
              const SizedBox(height: 16),
              Wrap(
                alignment: WrapAlignment.end,
                spacing: 8,
                runSpacing: 8,
                children: [
                  RwButton(label: '取消', onPressed: () => Navigator.pop(ctx)),
                  RwButton(
                    label: label,
                    primary: true,
                    onPressed: op == 'rename' && text.trim().isEmpty
                        ? null
                        : () => Navigator.pop(ctx, <String, dynamic>{
                            'confirm': true,
                            if (op == 'rename') 'title': text.trim(),
                            if (op == 'archive') 'archived': true,
                          }),
                  ),
                ],
              ),
            ],
          );
        },
      ),
    );
    if (result == null || !context.mounted) return;
    try {
      await onAction(op, result);
    } catch (error) {
      if (context.mounted) onError(error);
    }
  }

  @override
  Widget build(BuildContext context) => _SessionHeaderLayout(
    title: title,
    agent: agent,
    host: host,
    directory: directory,
    compact: compact,
    navigation: navigation,
    actions: this,
  );

  List<MenuChoice> _sessionCommands(BuildContext context) => [
    choice('在会话中查找', onSearch, icon: LucideIcons.search),
    if (session.writable && !session.running)
      for (final command in const [
        ('rename', 'session.rename', '重命名', LucideIcons.pencil),
        ('archive', 'session.archive', '归档会话', LucideIcons.archive),
        ('resume', 'session.resume', '继续对话', LucideIcons.play),
      ])
        if (session.supports(command.$2))
          choice(
            command.$3,
            () => _manage(context, command.$1, command.$3),
            icon: command.$4,
          ),
  ];
}

class _SummaryMark extends CustomPainter {
  const _SummaryMark(this.ink);
  final Color ink;

  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    canvas.scale(size.width / 20);
    final line = Paint()
      ..color = ink
      ..style = PaintingStyle.stroke
      ..strokeWidth = 1.6
      ..strokeCap = StrokeCap.round;
    for (final y in const [5.6, 14.4]) {
      canvas.drawCircle(Offset(4.5, y), 2.35, line);
      canvas.drawLine(Offset(10.2, y), Offset(17.8, y), line);
    }
    canvas.restore();
  }

  @override
  bool shouldRepaint(_SummaryMark old) => ink != old.ink;
}

/// Catalog labels are safe to show before the binding exists. Only the
/// installed session supplies controls and enables the title menu.
class _SessionHeaderLayout extends StatelessWidget {
  const _SessionHeaderLayout({
    required this.title,
    required this.agent,
    required this.host,
    required this.directory,
    required this.compact,
    this.navigation,
    this.actions,
  });
  final String title, agent, host, directory;
  final bool compact;
  final Widget? navigation;
  final SessionHeader? actions;

  @override
  Widget build(BuildContext context) => LayoutBuilder(
    builder: (context, box) {
      final t = context.rw;
      final small = box.maxWidth < 520;
      final tiny = box.maxWidth < 350;
      final short = box.maxWidth < 280;
      final controls = actions;
      final panelOpen = controls?.panelOpen ?? false;
      final summaryDocked = controls?.summaryDocked ?? false;
      final status = controls?.status ?? '';
      final source = string(
        object(controls?.session.value['forkedFrom'])['title'],
      );
      final path =
          '$host / $directory / $title${source.isEmpty ? '' : ' · 派生自 $source'}';
      final viewport = MediaQuery.sizeOf(context);
      final extent = !compact
          ? 32.0
          : viewport.width < 360
          ? 36.0
          : 40.0;
      final gap = !compact
          ? 6.0
          : viewport.width < 360
          ? 1.0
          : 3.0;
      final leading = navigation != null && !compact
          ? 10.0
          : small
          ? 8.0
          : compact
          ? 14.0
          : 20.0;
      // The adjacent surface determines the gutter. The transcript can
      // cross the small-title breakpoint when the left column changes.
      final trailing = compact
          ? (small ? 4.0 : 10.0)
          : (panelOpen ? 12.0 : 20.0);
      final beforeActions = compact ? 4.0 : 12.0;
      final leftWidth =
          box.maxWidth -
          leading -
          trailing -
          beforeActions -
          extent -
          (tiny || summaryDocked ? 0 : gap + 32) -
          (panelOpen || summaryDocked || short ? 0 : gap + 32);
      final dense = leftWidth <= 375;
      final badge = leftWidth > 235;
      final space = leftWidth <= 235
          ? 2.0
          : dense
          ? 3.0
          : 6.0;
      final height = math.max(
        viewport.height <= 420
            ? 40.0
            : viewport.height <= 520
            ? 42.0
            : compact
            ? 50.0
            : 54.0,
        40.0 + math.max(0.0, t.bodySize - 15),
      );
      final part = TextStyle(
        color: t.secondary,
        fontSize: dense ? t.captionSize : math.max(13, t.captionSize),
        height: 1.55,
      );
      final slash = Text(
        '/',
        style: part.copyWith(
          color: t.muted,
          fontSize: dense ? t.captionSize : math.max(12, t.bodySize - 2),
        ),
      );
      final breadcrumb = LayoutBuilder(
        builder: (context, slot) => Row(
          crossAxisAlignment: CrossAxisAlignment.baseline,
          textBaseline: TextBaseline.alphabetic,
          children: [
            if (slot.maxWidth >= 150)
              for (final label in [host, directory]) ...[
                ConstrainedBox(
                  constraints: BoxConstraints(maxWidth: slot.maxWidth * .24),
                  child: Text(
                    label,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: part,
                  ),
                ),
                SizedBox(width: space),
                slash,
                SizedBox(width: space),
              ],
            Expanded(
              child: Text(
                title,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: t.text,
                  fontWeight: FontWeight.w500,
                  height: 1.55,
                  fontSize: small ? t.uiSize : t.bodySize + 1,
                ),
              ),
            ),
          ],
        ),
      );
      return SizedBox(
        height: height,
        child: Padding(
          padding: EdgeInsets.only(left: leading, right: trailing),
          child: Row(
            children: [
              if (navigation != null) ...[
                navigation!,
                SizedBox(width: compact ? 7 : 8),
              ],
              if (badge) ...[
                Tooltip(
                  message: agent,
                  child: AgentBadge(agent, size: 19, announce: true),
                ),
                const SizedBox(width: 7),
              ],
              Expanded(
                child: Tooltip(
                  message: path,
                  excludeFromSemantics: true,
                  child: controls == null
                      ? breadcrumb
                      : AnchorMenu(
                          label: '会话操作',
                          choices: () => controls._sessionCommands(context),
                          child: breadcrumb,
                        ),
                ),
              ),
              SizedBox(width: beforeActions),
              if (status.isNotEmpty) ...[
                Tooltip(
                  message: '$agent · $status',
                  excludeFromSemantics: true,
                  child: Semantics(
                    liveRegion: true,
                    label: status,
                    excludeSemantics: true,
                    child: Padding(
                      padding: EdgeInsets.all(compact ? 2 : 8),
                      child: Row(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          if (status == '运行中' || status == '正在停止')
                            const RwRunningRing()
                          else
                            DecoratedBox(
                              decoration: BoxDecoration(
                                color: t.warn,
                                shape: BoxShape.circle,
                              ),
                              child: const SizedBox.square(dimension: 7),
                            ),
                          if (status != '运行中' && box.maxWidth >= 430) ...[
                            const SizedBox(width: 6),
                            Text(status, style: part),
                          ],
                        ],
                      ),
                    ),
                  ),
                ),
                SizedBox(width: gap),
              ],
              if (controls == null) ...[
                for (final icon in [
                  LucideIcons.ellipsis,
                  if (!tiny) LucideIcons.list,
                  if (!short) LucideIcons.panelRight,
                ]) ...[
                  if (icon != LucideIcons.ellipsis) SizedBox(width: gap),
                  SizedBox.square(
                    dimension: icon == LucideIcons.ellipsis ? extent : 32,
                    child: Icon(icon, size: 18, color: t.muted),
                  ),
                ],
              ] else ...[
                Tooltip(
                  message: '更多操作',
                  excludeFromSemantics: true,
                  child: AnchorMenu(
                    label: '更多操作',
                    alignRight: true,
                    width: 184,
                    choices: () => [
                      choice(
                        '文件收发箱',
                        () => controls.onInspect('files'),
                        icon: LucideIcons.file,
                      ),
                      choice(
                        '会话诊断',
                        () => controls.onInspect('session'),
                        icon: LucideIcons.activity,
                      ),
                      choice(
                        '打开设置',
                        controls.onSettings,
                        icon: LucideIcons.settings2,
                      ),
                      if (tiny)
                        choice(
                          controls.summaryOpen ? '关闭摘要' : '摘要',
                          controls.onTasks,
                          icon: LucideIcons.list,
                        ),
                      if (short)
                        choice(
                          '工作面板',
                          controls.onFiles,
                          icon: LucideIcons.panelRight,
                        ),
                    ],
                    child: SizedBox.square(
                      dimension: extent,
                      child: Icon(
                        LucideIcons.ellipsis,
                        size: 18,
                        color: t.secondary,
                      ),
                    ),
                  ),
                ),
                if (!tiny && !summaryDocked) ...[
                  SizedBox(width: gap),
                  _SummaryButton(
                    selected: controls.summaryOpen,
                    onTap: controls.onTasks,
                    focusNode: controls.summaryFocus,
                    group: controls.panelGroup,
                  ),
                ],
                if (!panelOpen && !summaryDocked && !short) ...[
                  SizedBox(width: gap),
                  RwIconButton(
                    icon: LucideIcons.panelRight,
                    tooltip: '工作面板',
                    extent: 32,
                    size: 18,
                    onPressed: controls.onFiles,
                  ),
                ],
              ],
            ],
          ),
        ),
      );
    },
  );
}
