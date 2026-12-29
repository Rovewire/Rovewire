part of 'panel.dart';

/// Displays a single revision at a time. Independent snapshots must never be
/// added together, even when the same relative file appears in both.
class WorkspaceChanges extends StatelessWidget {
  const WorkspaceChanges({
    super.key,
    required this.data,
    required this.onAction,
    this.onLocate,
    this.onDenied,
  });
  final WorkspaceData data;
  final WorkspaceAction onAction;
  final ValueChanged<WorkspaceLocation>? onLocate;
  final VoidCallback? onDenied;
  @override
  Widget build(BuildContext context) {
    if (!data.canRead) return _unavailable(data, null);
    if (data.changes.isEmpty)
      return const _Notice('暂无文件变更', icon: LucideIcons.fileDiff);
    return _History(key: ValueKey(data.scope), config: this);
  }
}

class _History extends StatefulWidget {
  const _History({required super.key, required this.config});
  final WorkspaceChanges config;
  @override
  State<_History> createState() => _HistoryState();
}

class _HistoryState extends State<_History> {
  ChangePointer? _selected;
  bool _denied = false;
  @override
  Widget build(BuildContext context) {
    final w = widget.config, t = context.rw;
    if (_denied) return _unavailable(w.data, null);
    final pointers = w.data.changes;
    final index = math.max(
      0,
      _selected == null ? 0 : pointers.indexOf(_selected!),
    );
    final pointer = pointers[index];
    return RwScrollArea(
      builder: (wheel) => ListView(
        controller: wheel,
        primary: false,
        padding: const EdgeInsets.all(12),
        children: [
          if (pointers.length > 1)
            Row(
              children: [
                RwIconButton(
                  icon: LucideIcons.chevronLeft,
                  tooltip: '更早的变更',
                  onPressed: index == pointers.length - 1
                      ? null
                      : () => setState(() => _selected = pointers[index + 1]),
                ),
                Expanded(
                  child: Text(
                    index == 0
                        ? '最近文件变更'
                        : '第 ${pointers.length - index} / ${pointers.length} 组变更',
                    textAlign: TextAlign.center,
                    style: TextStyle(fontSize: t.uiSize, color: t.secondary),
                  ),
                ),
                RwIconButton(
                  icon: LucideIcons.chevronRight,
                  tooltip: '更新的变更',
                  onPressed: index == 0
                      ? null
                      : () => setState(
                          () => _selected = index == 1
                              ? null
                              : pointers[index - 1],
                        ),
                ),
              ],
            ),
          _ChangeSection(
            key: ValueKey(pointer),
            pointer: pointer,
            canDiff: w.data.canDiff,
            onAction: w.onAction,
            onLocate: w.onLocate,
            onDenied: () {
              if (!mounted) return;
              setState(() => _denied = true);
              w.onDenied?.call();
            },
          ),
        ],
      ),
    );
  }
}

class _ChangeSection extends StatefulWidget {
  const _ChangeSection({
    required super.key,
    required this.pointer,
    required this.canDiff,
    required this.onAction,
    required this.onDenied,
    this.onLocate,
    this.compact = false,
  });
  final ChangePointer pointer;
  final bool canDiff, compact;
  final WorkspaceAction onAction;
  final VoidCallback onDenied;
  final ValueChanged<WorkspaceLocation>? onLocate;
  @override
  State<_ChangeSection> createState() => _ChangeSectionState();
}

class _ChangeSectionState extends State<_ChangeSection> {
  late final ChangeReader _reader;
  bool _expanded = true;
  late int _limit;
  @override
  void initState() {
    super.initState();
    _limit = widget.compact ? 3 : 20;
    _reader = ChangeReader(widget.pointer.seq, widget.canDiff, _request, () {
      if (mounted) setState(() {});
    });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(_reader.load());
    });
  }

  @override
  void dispose() {
    _reader.dispose();
    super.dispose();
  }

  Future<Json> _request(String action, Json payload) async {
    if (!mounted) throw const ClientFailure('stale_binding');
    final index = action == 'diff' ? payload['index'] as int : null;
    final pending = index == null ? null : _reader.diffs[index];
    try {
      final reply = await _read(widget.onAction, 'changes', {
        'action': action,
        ...payload,
      });
      if (!mounted) throw const ClientFailure('stale_binding');
      return checkedChange(reply, widget.pointer.seq);
    } catch (error) {
      final current = index == null || identical(_reader.diffs[index], pending);
      if (mounted && current && _revoked(error)) widget.onDenied();
      rethrow;
    }
  }

  Widget _counts(RwTokens t, int? added, int? deleted) {
    final style = TextStyle(
      fontSize: t.captionSize,
      fontFamily: t.mono,
      fontFamilyFallback: RwTokens.fallback,
      height: 1.5,
    );
    return Wrap(
      spacing: 6,
      alignment: WrapAlignment.end,
      children: [
        if (added != null)
          Text('+$added', style: style.copyWith(color: t.good)),
        if (deleted != null)
          Text('−$deleted', style: style.copyWith(color: t.danger)),
      ],
    );
  }

  Widget _row(RwTokens t, ChangeFile file, int index) {
    final diff = _reader.diffs[index], compact = widget.compact;
    final location = WorkspaceLocation(
      seq: widget.pointer.seq,
      cursor: widget.pointer.cursor,
      fileIndex: index,
    );
    final locate = widget.onLocate == null
        ? null
        : () => widget.onLocate!(location);
    final canExpand = file.reason.isEmpty;
    final toggle = canExpand
        ? () {
            if (diff == null) {
              _reader.open(index);
            } else {
              _reader.close(index);
            }
          }
        : null;
    final tap = compact && locate != null ? locate : toggle;
    final content = Container(
      constraints: BoxConstraints(minHeight: t.menuRow),
      padding: const EdgeInsets.symmetric(horizontal: 9, vertical: 4),
      child: Row(
        children: [
          if (compact || !canExpand)
            Icon(
              compact && (locate == null || !canExpand)
                  ? LucideIcons.fileDiff
                  : _icon(file.name),
              size: compact ? 15 : 13,
              color: t.secondary,
            )
          else
            _disclosure(
              context,
              diff != null,
              Icon(LucideIcons.chevronRight, size: 13, color: t.secondary),
            ),
          const SizedBox(width: 7),
          Expanded(
            flex: 3,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                Text(
                  file.name,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: t.text,
                    fontSize: t.uiSize - 1,
                    fontWeight: compact ? FontWeight.w400 : FontWeight.w500,
                  ),
                ),
                if (!compact && file.directory.isNotEmpty)
                  Text(
                    file.directory,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(color: t.muted, fontSize: t.captionSize),
                  ),
              ],
            ),
          ),
          const SizedBox(width: 6),
          Flexible(
            flex: 2,
            child: Align(
              alignment: Alignment.centerRight,
              child: !canExpand && !compact
                  ? Text(
                      file.reason,
                      style: TextStyle(color: t.muted, fontSize: t.captionSize),
                    )
                  : _counts(t, file.added, file.deleted),
            ),
          ),
        ],
      ),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Row(
          children: [
            Expanded(
              child: Tooltip(
                message: file.path,
                excludeFromSemantics: true,
                child: tap == null
                    ? content
                    : Semantics(
                        expanded: compact && locate != null
                            ? null
                            : diff != null,
                        child: RwAction(
                          onPressed: tap,
                          ripple: false,
                          scale: false,
                          child: content,
                        ),
                      ),
              ),
            ),
            if (compact && locate != null && toggle != null)
              RwIconButton(
                icon: LucideIcons.fileDiff,
                tooltip: '${diff == null ? '查看' : '收起'}差异 ${file.name}',
                selected: diff != null,
                onPressed: toggle,
                size: 15,
              ),
            if (locate != null && !compact)
              RwIconButton(
                icon: LucideIcons.locate,
                tooltip: '在对话中定位 ${file.name}',
                onPressed: locate,
                size: 14,
              ),
          ],
        ),
        if (diff != null)
          _Arrival(
            target: index,
            quick: true,
            onMount: true,
            child: _DiffView(diff: diff, retry: () => _reader.open(index)),
          ),
      ],
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw, summary = _reader.summary;
    if (summary == null) {
      return Padding(
        padding: const EdgeInsets.all(9),
        child: Semantics(
          liveRegion: true,
          child: Row(
            children: [
              Expanded(
                child: Text(
                  _reader.issue.isEmpty ? '正在加载文件变更…' : _reader.issue,
                  style: TextStyle(color: t.secondary, fontSize: t.uiSize - 1),
                ),
              ),
              if (_reader.issue.isNotEmpty)
                RwButton(label: '重试', compact: true, onPressed: _reader.load),
            ],
          ),
        ),
      );
    }
    final files = summary.files;
    if (files.isEmpty)
      return Text(
        '暂无文件变更',
        style: TextStyle(color: t.muted, fontSize: t.uiSize - 1),
      );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        _SectionHeading(
          widget.compact
              ? (summary.partial ? '最近文件变更（部分）' : '最近文件变更')
              : summary.title,
          expanded: _expanded,
          onTap: () => setState(() => _expanded = !_expanded),
          meta: _counts(t, summary.added, summary.deleted),
        ),
        if (_reader.notice.isNotEmpty)
          Semantics(
            liveRegion: true,
            child: Text(
              _reader.notice,
              style: TextStyle(color: t.warn, fontSize: t.captionSize),
            ),
          ),
        if (_expanded) ...[
          for (int i = 0; i < math.min(files.length, _limit); i++)
            _row(t, files[i], i),
          if (files.length > _limit)
            _More(
              '再显示 ${math.min(20, files.length - _limit)} 项',
              () => setState(() => _limit += 20),
            ),
        ],
      ],
    );
  }
}

class _DiffView extends StatelessWidget {
  const _DiffView({required this.diff, required this.retry});
  final ChangeDiff diff;
  final VoidCallback retry;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final note = TextStyle(color: t.secondary, fontSize: t.captionSize);
    if (diff.loading || diff.issue.isNotEmpty || diff.text.isEmpty) {
      return Padding(
        padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 4),
        child: Row(
          children: [
            Expanded(
              child: Text(
                diff.loading
                    ? '正在加载文件差异…'
                    : diff.issue.isEmpty
                    ? '没有可显示的文本差异'
                    : diff.issue,
                style: note,
              ),
            ),
            if (diff.issue.isNotEmpty)
              RwButton(label: '重试', compact: true, onPressed: retry),
          ],
        ),
      );
    }
    final lines = diff.text.replaceAll('\r\n', '\n').split('\n');
    final style = TextStyle(
      fontFamily: t.mono,
      fontFamilyFallback: RwTokens.fallback,
      fontSize: t.captionSize,
      height: 1.5,
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Container(
          margin: const EdgeInsets.fromLTRB(8, 4, 4, 8),
          padding: const EdgeInsets.symmetric(vertical: 8),
          decoration: BoxDecoration(
            color: t.code,
            border: Border.all(color: t.border2),
            borderRadius: BorderRadius.circular(12),
          ),
          constraints: const BoxConstraints(maxHeight: 344),
          child: SelectionArea(
            child: RwScrollArea(
              builder: (wheel) => ListView.builder(
                controller: wheel,
                primary: false,
                shrinkWrap: true,
                itemCount: lines.length,
                itemBuilder: (_, i) {
                  final line = lines[i];
                  final color = line.startsWith('@@')
                      ? t.accentBright
                      : line.startsWith('+') && !line.startsWith('+++ ')
                      ? t.good
                      : line.startsWith('-') && !line.startsWith('--- ')
                      ? t.danger
                      : null;
                  return Container(
                    color: color?.withValues(
                      alpha: t.highContrast ? 0.16 : 0.10,
                    ),
                    padding: const EdgeInsets.symmetric(horizontal: 10),
                    child: Text(
                      line,
                      style: style.copyWith(color: color ?? t.text),
                    ),
                  );
                },
              ),
            ),
          ),
        ),
        if (diff.partial) Text('仅显示部分差异。', style: note),
      ],
    );
  }
}
