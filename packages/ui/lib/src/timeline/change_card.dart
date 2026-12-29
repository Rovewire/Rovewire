part of 'conversation.dart';

class _ChangeCard extends StatefulWidget {
  const _ChangeCard({super.key, required this.item, required this.owner});
  final TimelineChange item;
  final _ConversationState owner;
  @override
  State<_ChangeCard> createState() => _ChangeCardState();
}

class _ChangeCardState extends State<_ChangeCard> {
  late final ChangeReader reader;
  static const _pageSize = 32;
  int _page = 0;
  _ConversationState get owner => widget.owner;
  bool get open => owner._expanded[widget.item.id] ?? false;
  @override
  void initState() {
    super.initState();
    reader = ChangeReader(
      widget.item.seq,
      owner._data.canDiff,
      owner.config.onChanges,
      () {
        if (!mounted) return;
        setState(() {});
        owner._schedule();
      },
    );
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) unawaited(reader.load());
    });
  }

  @override
  void dispose() {
    reader.dispose();
    super.dispose();
  }

  Widget _counts(int? added, int? deleted) {
    final t = context.rw;
    final style = TextStyle(
      fontSize: t.captionSize,
      fontFamily: t.mono,
      fontWeight: FontWeight.w600,
      height: 1.5,
    );
    return Wrap(
      spacing: 6,
      children: [
        if (added != null)
          Text('+$added', style: style.copyWith(color: t.good)),
        if (deleted != null)
          Text('−$deleted', style: style.copyWith(color: t.danger)),
      ],
    );
  }

  Widget _file(ChangeFile file, int index) {
    final t = context.rw, entry = reader.diffs[index];
    final active = entry != null;
    final style = TextStyle(
      color: t.text,
      fontSize: _codeSize(t),
      height: 1.55,
    );
    final row = Padding(
      padding: const EdgeInsets.symmetric(horizontal: 6, vertical: 5),
      child: Row(
        children: [
          if (file.reason.isEmpty) ...[
            _Chevron(active, size: 11),
            const SizedBox(width: 6),
          ],
          Expanded(
            child: Row(
              children: [
                Flexible(
                  child: Text(
                    file.name,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: style.copyWith(fontWeight: FontWeight.w600),
                  ),
                ),
                if (file.directory.isNotEmpty) ...[
                  const SizedBox(width: 6),
                  Flexible(
                    child: Text(
                      file.directory,
                      maxLines: 1,
                      overflow: TextOverflow.ellipsis,
                      style: style.copyWith(color: t.muted),
                    ),
                  ),
                ],
              ],
            ),
          ),
          const SizedBox(width: 6),
          if (file.reason.isNotEmpty)
            Text(
              file.reason,
              style: style.copyWith(color: t.muted, fontSize: t.captionSize),
            )
          else
            _counts(file.added, file.deleted),
        ],
      ),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        Tooltip(
          message: file.path,
          child: file.reason.isNotEmpty
              ? row
              : Builder(
                  builder: (button) => Semantics(
                    container: true,
                    expanded: active,
                    child: RwAction(
                      ripple: false,
                      scale: false,
                      onPressed: () => owner._disclose(button, () {
                        if (active) {
                          reader.close(index);
                        } else {
                          unawaited(reader.open(index));
                        }
                      }),
                      child: row,
                    ),
                  ),
                ),
        ),
        if (entry != null)
          Padding(
            padding: const EdgeInsets.only(left: 16, top: 4),
            child: _Reveal(
              child: entry.loading
                  ? _note('正在加载文件差异…')
                  : entry.issue.isNotEmpty
                  ? _note(entry.issue, retry: () => reader.open(index))
                  : entry.text.isEmpty
                  ? _note('没有可显示的文本差异')
                  : Column(
                      crossAxisAlignment: CrossAxisAlignment.stretch,
                      children: [
                        Container(
                          clipBehavior: Clip.antiAlias,
                          decoration: BoxDecoration(
                            color: t.shell,
                            border: Border.all(color: t.border2),
                            borderRadius: BorderRadius.circular(12),
                          ),
                          child: _Log(
                            text: entry.text,
                            query: '',
                            diff: true,
                            copy: owner.config.onCopy,
                          ),
                        ),
                        if (entry.partial) _note('仅显示部分差异。'),
                      ],
                    ),
            ),
          ),
      ],
    );
  }

  Widget _note(String text, {VoidCallback? retry}) {
    final t = context.rw;
    return Padding(
      padding: const EdgeInsets.symmetric(vertical: 8, horizontal: 12),
      child: Semantics(
        liveRegion: true,
        child: Wrap(
          spacing: 8,
          crossAxisAlignment: WrapCrossAlignment.center,
          children: [
            Text(
              text,
              style: TextStyle(color: t.muted, fontSize: t.captionSize),
            ),
            if (retry != null && !text.endsWith('不可用'))
              RwButton(label: '重试', compact: true, onPressed: retry),
          ],
        ),
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw, summary = reader.summary;
    final muted = summary == null;
    if (summary != null && summary.files.isEmpty && reader.notice.isEmpty)
      return const SizedBox.shrink();
    final pending = owner._openFiles[widget.item.id];
    if (open && summary != null && pending != null) {
      owner._openFiles.remove(widget.item.id);
      if (pending.revision == widget.item.revision &&
          pending.index < summary.files.length) {
        _page = pending.index ~/ _pageSize;
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (mounted && open && reader.summary == summary)
            unawaited(reader.open(pending.index));
        });
      }
    }
    final pages = ((summary?.files.length ?? 0) / _pageSize).ceil();
    final page = _page.clamp(0, math.max(0, pages - 1)).toInt();
    final start = page * _pageSize;
    return Container(
      decoration: BoxDecoration(
        color: muted ? t.l1 : t.l2,
        border: Border.all(color: muted ? t.border : t.border2),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (reader.notice.isNotEmpty) _note(reader.notice),
          if (reader.issue.isNotEmpty)
            _note(reader.issue, retry: reader.load)
          else if (summary == null)
            _note('正在加载文件变更…')
          else ...[
            Builder(
              builder: (button) => Semantics(
                container: true,
                expanded: open,
                child: RwAction(
                  radius: 12,
                  ripple: false,
                  scale: false,
                  onPressed: () => owner._disclose(button, () {
                    owner._expanded[widget.item.id] = !open;
                    if (!open) {
                      for (final i in reader.diffs.keys.toList()) {
                        reader.close(i);
                      }
                    }
                  }),
                  child: Container(
                    constraints: const BoxConstraints(minHeight: 36),
                    padding: const EdgeInsets.symmetric(
                      horizontal: 12,
                      vertical: 8,
                    ),
                    child: Row(
                      children: [
                        _Chevron(open),
                        const SizedBox(width: 6),
                        Icon(LucideIcons.fileDiff, size: 13, color: t.text),
                        const SizedBox(width: 6),
                        Expanded(
                          child: Text(
                            summary.title,
                            style: TextStyle(
                              fontSize: _codeSize(t),
                              color: t.text,
                              height: 1.55,
                              fontWeight: FontWeight.w600,
                            ),
                          ),
                        ),
                        const SizedBox(width: 6),
                        _counts(summary.added, summary.deleted),
                      ],
                    ),
                  ),
                ),
              ),
            ),
            if (open)
              _Reveal(
                child: Container(
                  margin: const EdgeInsets.fromLTRB(12, 0, 12, 8),
                  padding: const EdgeInsets.only(top: 8),
                  decoration: BoxDecoration(
                    border: Border(top: BorderSide(color: t.border)),
                  ),
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      if (pages > 1)
                        Builder(
                          builder: (pager) => Row(
                            mainAxisAlignment: MainAxisAlignment.end,
                            children: [
                              RwIconButton(
                                icon: LucideIcons.chevronLeft,
                                tooltip: '上一页文件',
                                onPressed: page == 0
                                    ? null
                                    : () => owner._disclose(
                                        pager,
                                        () => _page = page - 1,
                                      ),
                              ),
                              Text(
                                '${page + 1} / $pages',
                                style: TextStyle(
                                  color: t.muted,
                                  fontSize: t.captionSize,
                                ),
                              ),
                              RwIconButton(
                                icon: LucideIcons.chevronRight,
                                tooltip: '下一页文件',
                                onPressed: page == pages - 1
                                    ? null
                                    : () => owner._disclose(
                                        pager,
                                        () => _page = page + 1,
                                      ),
                              ),
                            ],
                          ),
                        ),
                      for (
                        int i = start;
                        i < math.min(start + _pageSize, summary.files.length);
                        i++
                      )
                        Padding(
                          padding: EdgeInsets.only(top: i == start ? 0 : 4),
                          child: _file(summary.files[i], i),
                        ),
                    ],
                  ),
                ),
              ),
          ],
        ],
      ),
    );
  }
}
