part of 'panel.dart';

/// Both slots are sized by the drawer's scroll view. Building this record
/// performs no reads. Only the mounted slot requests the latest summary.
({Widget activity, Widget fileContext}) workspaceDrawerContexts({
  required WorkspaceData? data,
  required WorkspaceAction onAction,
  ValueChanged<WorkspaceLocation>? onLocate,
  ValueChanged<Json>? onMedia,
  VoidCallback? onDenied,
}) {
  if (data == null || !data.canRead) {
    return (
      activity: data == null ? const _Notice('暂无会话') : _unavailable(data, null),
      fileContext: const SizedBox.shrink(),
    );
  }
  WorkspaceContext slot(bool filesOnly) => WorkspaceContext(
    data: data,
    onAction: onAction,
    onLocate: onLocate,
    onMedia: onMedia,
    onDenied: onDenied,
    filesOnly: filesOnly,
    shrinkWrap: true,
  );
  return (activity: slot(false), fileContext: slot(true));
}

/// A context rail independent of the file browser. It only uses authorized
/// metadata and delegates all attachment reads to the application.
class WorkspaceContext extends StatelessWidget {
  const WorkspaceContext({
    super.key,
    required this.data,
    required this.onAction,
    this.onLocate,
    this.onMedia,
    this.onDenied,
    this.filesOnly = false,
    this.shrinkWrap = false,
  });
  final WorkspaceData data;
  final WorkspaceAction onAction;
  final ValueChanged<WorkspaceLocation>? onLocate;
  final ValueChanged<Json>? onMedia;
  final VoidCallback? onDenied;
  final bool filesOnly, shrinkWrap;

  @override
  Widget build(BuildContext context) {
    if (!data.canRead) return _unavailable(data, null);
    return _ContextBody(key: ValueKey(data.scope), config: this);
  }
}

class _ContextBody extends StatefulWidget {
  const _ContextBody({super.key, required this.config});
  final WorkspaceContext config;
  @override
  State<_ContextBody> createState() => _ContextBodyState();
}

class _ContextBodyState extends State<_ContextBody> {
  bool _denied = false;
  @override
  Widget build(BuildContext context) {
    final w = widget.config;
    if (_denied) return _unavailable(w.data, null);
    Iterable<Widget> sections(ContextGroupKind kind) sync* {
      for (final group in w.data.groups.where((g) => g.kind == kind)) {
        yield _ContextSection(
          key: ValueKey(group.label),
          group: group,
          summary: w.shrinkWrap && !w.filesOnly,
          onLocate: w.onLocate,
          onMedia: w.onMedia,
        );
      }
    }

    final latest = w.data.changes.firstOrNull;
    final changes = latest == null
        ? null
        : _ChangeSection(
            key: ValueKey(latest),
            pointer: latest,
            canDiff: w.data.canDiff,
            onAction: w.onAction,
            onLocate: w.onLocate,
            compact: true,
            onDenied: () {
              if (!mounted) return;
              setState(() => _denied = true);
              w.onDenied?.call();
            },
          );
    // A full rail leads with work. A drawer summary leads with outputs,
    // while the file tab only exposes the three file-related groups.
    final children = <Widget>[
      if (w.filesOnly && changes != null) changes,
      if (w.filesOnly || w.shrinkWrap) ...sections(ContextGroupKind.outputs),
      if (!w.filesOnly) ...sections(ContextGroupKind.work),
      if (!w.filesOnly && !w.shrinkWrap) ...[
        ...sections(ContextGroupKind.details),
        ...sections(ContextGroupKind.outputs),
      ],
      ...sections(ContextGroupKind.sources),
      if (!w.filesOnly && changes != null) changes,
      if (!w.filesOnly && w.shrinkWrap) ...sections(ContextGroupKind.details),
    ];
    if (w.shrinkWrap)
      return Column(mainAxisSize: MainAxisSize.min, children: children);
    if (children.isEmpty) return const _Notice('暂无文件');
    return RwScrollArea(
      builder: (wheel) => ListView(
        controller: wheel,
        primary: false,
        padding: const EdgeInsets.all(12),
        children: children,
      ),
    );
  }
}

class _SectionHeading extends StatelessWidget {
  const _SectionHeading(
    this.title, {
    required this.expanded,
    required this.onTap,
    this.meta,
  });
  final String title;
  final bool expanded;
  final VoidCallback onTap;
  final Widget? meta;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Semantics(
      expanded: expanded,
      child: RwAction(
        onPressed: onTap,
        scale: false,
        ripple: false,
        child: Container(
          constraints: BoxConstraints(minHeight: t.menuRow),
          padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
          child: Row(
            children: [
              Expanded(
                child: Text(
                  title,
                  style: TextStyle(
                    fontSize: t.uiSize - 1,
                    fontWeight: FontWeight.w500,
                    color: t.secondary,
                  ),
                ),
              ),
              if (meta != null) ...[
                const SizedBox(width: 6),
                Flexible(
                  fit: FlexFit.loose,
                  child: Align(alignment: Alignment.centerRight, child: meta!),
                ),
              ],
              const SizedBox(width: 6),
              _disclosure(
                context,
                expanded,
                Icon(LucideIcons.chevronRight, size: 14, color: t.muted),
              ),
            ],
          ),
        ),
      ),
    );
  }
}

class _More extends StatelessWidget {
  const _More(this.label, this.onTap);
  final String label;
  final VoidCallback onTap;
  @override
  Widget build(BuildContext context) => RwAction(
    onPressed: onTap,
    scale: false,
    ripple: false,
    child: Container(
      alignment: Alignment.centerLeft,
      constraints: BoxConstraints(minHeight: context.rw.menuRow),
      padding: const EdgeInsets.only(left: 33, right: 10),
      child: Text(
        label,
        style: TextStyle(
          color: context.rw.muted,
          fontSize: context.rw.uiSize - 1,
        ),
      ),
    ),
  );
}

class _ContextSection extends StatefulWidget {
  const _ContextSection({
    required super.key,
    required this.group,
    required this.summary,
    this.onLocate,
    this.onMedia,
  });
  final ContextGroup group;
  final bool summary;
  final ValueChanged<WorkspaceLocation>? onLocate;
  final ValueChanged<Json>? onMedia;
  @override
  State<_ContextSection> createState() => _ContextSectionState();
}

class _ContextSectionState extends State<_ContextSection> {
  bool _expanded = true, _all = false;
  int _limit = 6;

  Widget _contextIcon(ContextEntry entry, RwTokens t) {
    if (entry.kind == ContextKind.device)
      return AgentBadge(entry.name, size: 16, avatar: false);
    final icon = switch (entry.kind) {
      ContextKind.agent => LucideIcons.bot,
      ContextKind.job => LucideIcons.squareTerminal,
      ContextKind.plan => switch (entry.state) {
        'completed' => LucideIcons.circleCheck,
        'in_progress' => LucideIcons.circleDot,
        _ => LucideIcons.circleDashed,
      },
      ContextKind.folder => LucideIcons.folder,
      ContextKind.model => LucideIcons.cpu,
      ContextKind.mode => LucideIcons.settings2,
      ContextKind.diagnostic => LucideIcons.activity,
      ContextKind.request => LucideIcons.triangleAlert,
      ContextKind.queue => LucideIcons.messagesSquare,
      ContextKind.image => LucideIcons.fileImage,
      ContextKind.audio => LucideIcons.fileAudio,
      ContextKind.video => LucideIcons.fileVideo,
      _ => _icon(entry.name),
    };
    return Icon(
      icon,
      size: 16,
      color: switch (entry.state) {
        'completed' => t.good,
        'in_progress' => t.accentBright,
        'failed' => t.danger,
        _ => entry.kind == ContextKind.request ? t.warn : t.secondary,
      },
    );
  }

  Widget _row(RwTokens t, ContextEntry entry) {
    final bool multiline = const {
      ContextKind.plan,
      ContextKind.agent,
      ContextKind.job,
    }.contains(entry.kind);
    final muted = const {
      'completed',
      'inactive',
      'killed',
    }.contains(entry.state);
    final locate = entry.location != null && widget.onLocate != null
        ? () => widget.onLocate!(entry.location!)
        : null;
    final preview = entry.media != null && widget.onMedia != null
        ? () => widget.onMedia!(entry.media!)
        : null;
    final action = preview ?? locate;
    final content = Container(
      constraints: BoxConstraints(minHeight: t.menuRow),
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 5),
      child: Row(
        crossAxisAlignment: multiline
            ? CrossAxisAlignment.start
            : CrossAxisAlignment.center,
        children: [
          Padding(
            padding: EdgeInsets.only(top: multiline ? 2 : 0),
            child: _contextIcon(entry, t),
          ),
          const SizedBox(width: 8),
          Expanded(
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  entry.name,
                  maxLines: multiline ? null : 1,
                  overflow: multiline ? null : TextOverflow.ellipsis,
                  style: TextStyle(
                    fontSize: math.max(13, t.uiSize - 1),
                    height: 1.55,
                    color: muted ? t.muted : t.text,
                  ),
                ),
                if (entry.detail.isNotEmpty && multiline)
                  Text(
                    entry.detail,
                    style: TextStyle(
                      fontSize: t.captionSize,
                      color: t.secondary,
                      height: 1.45,
                    ),
                  ),
              ],
            ),
          ),
          if (entry.meta.isNotEmpty) ...[
            const SizedBox(width: 8),
            ConstrainedBox(
              constraints: BoxConstraints(maxWidth: t.captionSize * 5.5),
              child: Text(
                entry.meta,
                textAlign: TextAlign.end,
                maxLines: 2,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: t.captionSize,
                  color: switch (entry.state) {
                    'failed' => t.danger,
                    'running' || 'accepted' || 'resident' => t.accentBright,
                    _ => entry.kind == ContextKind.request ? t.warn : t.muted,
                  },
                ),
              ),
            ),
          ],
        ],
      ),
    );
    final item = Tooltip(
      message: entry.kind == ContextKind.reference ? entry.detail : entry.name,
      excludeFromSemantics: true,
      child: action == null
          ? content
          : RwAction(
              onPressed: action,
              ripple: false,
              scale: false,
              child: content,
            ),
    );
    if (preview == null || locate == null) return item;
    return Row(
      children: [
        Expanded(child: item),
        RwIconButton(
          icon: LucideIcons.locate,
          tooltip: '在对话中定位 ${entry.name}',
          onPressed: locate,
          size: 14,
        ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw, group = widget.group;
    final count = group.entries.length;
    final compact =
        group.compactFrom > 0 || (group.compactCount ?? count) < count;
    final from = _all ? 0 : group.compactFrom;
    final visible = _all
        ? count
        : math.min(count - from, group.compactCount ?? count);
    final plan = group.compactFrom > 0;
    final tasks =
        group.entries.first.kind == ContextKind.agent ||
        group.entries.first.kind == ContextKind.job;
    return Padding(
      padding: const EdgeInsets.only(bottom: 12),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          _SectionHeading(
            widget.summary && group.kind == ContextGroupKind.sources
                ? '来源'
                : group.label,
            expanded: _expanded,
            onTap: () => setState(() => _expanded = !_expanded),
            meta: Text(
              group.meta,
              style: TextStyle(fontSize: t.captionSize, color: t.muted),
            ),
          ),
          if (_expanded) ...[
            for (final entry
                in group.entries.skip(from).take(math.min(_limit, visible)))
              _row(t, entry),
            if (visible > _limit)
              _More(
                '再显示 ${math.min(20, visible - _limit)} 项',
                () => setState(() => _limit += 20),
              ),
            if (compact)
              _More(
                _all
                    ? (plan ? '收起已完成步骤' : '收起')
                    : plan
                    ? '展开前 $from 个已完成步骤'
                    : tasks
                    ? '查看其余 ${count - visible} 项'
                    : '查看全部',
                () => setState(() {
                  _all = !_all;
                  _limit = _all ? 20 : 6;
                }),
              ),
          ],
        ],
      ),
    );
  }
}
