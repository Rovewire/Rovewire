part of 'conversation.dart';

double _codeSize(RwTokens t) => math.max(12, t.bodySize - 2.5);

extension _Messages on _ConversationState {
  Widget _content(
    BuildContext context,
    _Row row,
    bool narrow,
    bool short,
    String Function() currentText,
  ) {
    final item = row.item, t = context.rw;
    final match = _hit?.id == row.id;
    final query = match ? _query.text : '';
    switch (item) {
      case TimelineMessage():
        final body = row.block?.text ?? item.text;
        final user = item.user;
        final first = row.index == 0;
        final children = <Widget>[];
        if (body.isNotEmpty || row.block != null) {
          if (user) {
            final pad = short
                ? 8.0
                : narrow
                ? 9.0
                : 11.0;
            children.add(
              FractionallySizedBox(
                widthFactor: narrow ? 0.9 : 0.78,
                alignment: Alignment.centerRight,
                child: Align(
                  alignment: Alignment.centerRight,
                  child: Container(
                    key: ValueKey('bubble:${row.id}'),
                    padding: EdgeInsets.fromLTRB(
                      narrow || short ? 14 : 18,
                      first ? pad : 0,
                      narrow || short ? 14 : 18,
                      row.last ? pad : 0,
                    ),
                    decoration: BoxDecoration(
                      color: t.bubble,
                      borderRadius: BorderRadius.vertical(
                        top: Radius.circular(first ? 18 : 0),
                        bottom: Radius.circular(row.last ? 18 : 0),
                      ),
                    ),
                    child: _marked(
                      body,
                      query,
                      TextStyle(
                        color: t.text,
                        fontSize: t.bodySize,
                        height: short ? 1.5 : 1.65,
                      ),
                    ),
                  ),
                ),
              ),
            );
          } else {
            final doc = row.doc ?? _rows.cache.read(item.id, item.text);
            final from = row.index,
                to = row.block == null ? doc.blocks.length : from + 1;
            children.add(
              Column(
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  for (int i = from; i < to; i++)
                    _RichBlock(
                      key: ValueKey(i),
                      doc: doc,
                      index: i,
                      query: query,
                      short: short,
                      streaming: item.streaming && i == doc.blocks.length - 1,
                      copy: config.onCopy == null ? null : _copyText,
                      link: _link,
                    ),
                ],
              ),
            );
          }
        }
        if (row.last && item.media.isNotEmpty) {
          if (children.isNotEmpty) children.add(SizedBox(height: user ? 8 : 6));
          children.add(
            Wrap(
              spacing: 8,
              runSpacing: 8,
              alignment: user ? WrapAlignment.end : WrapAlignment.start,
              children: [for (final media in item.media) _media(media, t)],
            ),
          );
        }
        if (item.queueId != null) {
          children.add(
            Wrap(
              crossAxisAlignment: WrapCrossAlignment.center,
              children: [
                Text(
                  '等待接收',
                  style: TextStyle(color: t.secondary, fontSize: t.captionSize),
                ),
                if (_data.canRemoveSteer &&
                    config.onRemoveSteer != null &&
                    item.queueId!.isNotEmpty)
                  RwButton(
                    label: '移除',
                    compact: true,
                    onPressed: () => config.onRemoveSteer!(item.queueId!),
                  ),
              ],
            ),
          );
        }
        final message = Column(
          crossAxisAlignment: user
              ? CrossAxisAlignment.end
              : CrossAxisAlignment.stretch,
          children: children,
        );
        if (item.text.isEmpty) return message;
        return _MessageActions(
          text: currentText,
          user: user,
          onQuote: _quote,
          onCopy: config.onCopy == null ? null : _copyText,
          child: message,
        );
      case TimelineGroup():
        return _process(item, query);
      case TimelineChange():
        return _ChangeCard(
          key: ValueKey((item.id, item.revision)),
          item: item,
          owner: this,
        );
      case TimelineTask():
        final state = const {
          'accepted': '启动中',
          'resident': '驻留',
          'inactive': '未活跃',
          'running': '运行中',
          'stopping': '停止中',
          'killed': '已停止',
          'failed': '失败',
          'completed': '已完成',
        }[item.status]!;
        return Row(
          children: [
            Icon(
              item.agent ? LucideIcons.bot : LucideIcons.terminal,
              size: 14,
              color: t.muted,
            ),
            const SizedBox(width: 6),
            Expanded(
              child: _marked(
                [
                  item.label,
                  item.progress,
                ].where((v) => v.isNotEmpty).join(' · '),
                query,
                TextStyle(fontSize: t.bodySize - 2, color: t.secondary),
              ),
            ),
            Text(
              state,
              style: TextStyle(
                color: item.status == 'failed' ? t.danger : t.muted,
                fontSize: t.captionSize,
              ),
            ),
          ],
        );
      case TimelineNotice():
        if (item.id == 'history-gap') {
          return Center(
            child: RwButton(
              label: config.loadingOlder ? '正在加载后续记录…' : '加载后续记录',
              compact: true,
              onPressed: config.loadingOlder ? null : config.onContinueHistory,
            ),
          );
        }
        if (item.id == 'older') {
          final loading = _fetching || config.loadingOlder;
          return Center(
            child: RwButton(
              key: _olderKey,
              label: loading
                  ? '正在加载更早历史…'
                  : _loadFailed
                  ? '加载失败，重试'
                  : '加载更早历史',
              compact: true,
              onPressed: loading ? null : _older,
            ),
          );
        }
        if (item.id == 'outgoing')
          return config.outgoing ?? const SizedBox.shrink();
        if (item.id == 'empty')
          return Padding(
            padding: EdgeInsets.only(top: (_height * .33 - 56).clamp(6, 360)),
            child: Column(
              children: [
                AgentBadge(_data.agentLabel, size: 28, announce: true),
                const SizedBox(height: 10),
                Text(
                  config.emptyMessage ?? _data.emptyMessage,
                  textAlign: TextAlign.center,
                  style: TextStyle(fontSize: t.uiSize, color: t.muted),
                ),
              ],
            ),
          );
        return Semantics(
          liveRegion: true,
          child: Wrap(
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 8,
            children: [
              _marked(
                item.text,
                query,
                TextStyle(
                  fontSize: t.bodySize - 2,
                  color: item.status == 'failed'
                      ? t.danger
                      : item.status == 'unknown'
                      ? t.warn
                      : t.secondary,
                ),
              ),
              if (item.switchModel && config.onSwitchModel != null)
                RwButton(
                  label: '切换模型',
                  compact: true,
                  onPressed: config.onSwitchModel,
                ),
            ],
          ),
        );
    }
  }

  Widget _media(TimelineMedia media, RwTokens t) {
    if (media.canOpen && config.mediaBuilder != null)
      return config.mediaBuilder!(pane, media);
    final icon = switch (media.type) {
      'image' => LucideIcons.image,
      'audio' => LucideIcons.audioLines,
      'video' => LucideIcons.video,
      _ => LucideIcons.paperclip,
    };
    final content = Padding(
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          Icon(icon, size: 18, color: t.secondary),
          const SizedBox(width: 8),
          Flexible(
            child: Text(
              media.name,
              overflow: TextOverflow.ellipsis,
              style: TextStyle(color: t.text, fontSize: t.uiSize),
            ),
          ),
          if (media.canOpen || media.resourceId.isNotEmpty) ...[
            const SizedBox(width: 12),
            Text(
              media.canOpen ? '预览' : '不可用',
              style: TextStyle(
                color: media.canOpen ? t.accentBright : t.muted,
                fontSize: t.captionSize,
              ),
            ),
          ],
        ],
      ),
    );
    if (!media.canOpen) return content;
    return RwAction(
      radius: 12,
      background: t.l1,
      border: t.border,
      onPressed: () => config.onMedia(media.toJson()),
      child: content,
    );
  }
}

class _MessageActions extends StatefulWidget {
  const _MessageActions({
    required this.text,
    required this.user,
    required this.child,
    required this.onCopy,
    required this.onQuote,
  });
  final String Function() text;
  final bool user;
  final Future<void> Function(String)? onCopy;
  final ValueChanged<String> onQuote;
  final Widget child;
  @override
  State<_MessageActions> createState() => _MessageActionsState();
}

class _MessageActionsState extends State<_MessageActions> {
  bool hover = false, focused = false, mountedActions = false;
  FocusNode? _copyFocus, _quoteFocus;

  // The first Tab can reach a message before the pointer does. Transfer
  // focus to the appropriate end of the toolbar as soon as it is built.
  void _activate(bool value) {
    if (!value || mountedActions) return;
    final backwards = HardwareKeyboard.instance.isShiftPressed;
    final node = FocusNode();
    if (backwards || widget.onCopy == null) {
      _quoteFocus = node;
    } else {
      _copyFocus = node;
    }
    setState(() => mountedActions = true);
    node.requestFocus();
  }

  @override
  void dispose() {
    _copyFocus?.dispose();
    _quoteFocus?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final show = hover || focused;
    return MouseRegion(
      onEnter: (_) => setState(() {
        hover = true;
        mountedActions = true;
      }),
      onExit: (_) => setState(() => hover = false),
      child: Focus(
        canRequestFocus: false,
        onFocusChange: (v) => setState(() => focused = v),
        child: Stack(
          fit: StackFit.passthrough,
          clipBehavior: Clip.none,
          children: [
            widget.child,
            Positioned(
              top: 0,
              left: widget.user ? 0 : null,
              right: widget.user ? null : 0,
              child:
                  !mountedActions && !MediaQuery.accessibleNavigationOf(context)
                  ? Focus(
                      onFocusChange: _activate,
                      child: const SizedBox.square(dimension: 26),
                    )
                  : SelectionContainer.disabled(
                      child: IgnorePointer(
                        ignoring: !show,
                        child: TweenAnimationBuilder<double>(
                          key: ValueKey(t.reducedMotion),
                          duration: t.fast,
                          tween: Tween(begin: 0, end: show ? 1 : 0),
                          curve: RwTokens.quickCurve,
                          builder: (_, opacity, child) =>
                              Opacity(opacity: opacity, child: child),
                          child: DecoratedBox(
                            decoration: BoxDecoration(
                              color: t.l2,
                              border: Border.all(color: t.border),
                              borderRadius: BorderRadius.circular(8),
                            ),
                            child: Row(
                              mainAxisSize: MainAxisSize.min,
                              children: [
                                if (widget.onCopy != null)
                                  _Copy(
                                    text: widget.text(),
                                    copy: (_) => widget.onCopy!(widget.text()),
                                    label: '复制消息',
                                    focusNode: _copyFocus,
                                  ),
                                RwIconButton(
                                  icon: LucideIcons.quote,
                                  tooltip: '引用消息',
                                  focusNode: _quoteFocus,
                                  extent: 26,
                                  size: 14,
                                  onPressed: () =>
                                      widget.onQuote(widget.text()),
                                ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    ),
            ),
          ],
        ),
      ),
    );
  }
}

class _Copy extends StatefulWidget {
  const _Copy({
    required this.text,
    required this.copy,
    required this.label,
    this.focusNode,
    this.caption = false,
  });
  final String text, label;
  final FocusNode? focusNode;
  final Future<void> Function(String) copy;
  final bool caption;
  @override
  State<_Copy> createState() => _CopyState();
}

class _CopyState extends State<_Copy> {
  String status = '';
  Timer? reset;
  @override
  void dispose() {
    reset?.cancel();
    super.dispose();
  }

  Future<void> _copy() async {
    String result;
    final text = widget.text;
    try {
      await widget.copy(text);
      result = '已复制';
    } catch (_) {
      result = '复制失败';
    }
    if (!mounted || widget.text != text) return;
    setState(() => status = result);
    reset?.cancel();
    reset = Timer(const Duration(milliseconds: 1500), () {
      if (mounted) setState(() => status = '');
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw, ok = status == '已复制';
    final icon = ok
        ? LucideIcons.check
        : status.isEmpty
        ? LucideIcons.copy
        : LucideIcons.x;
    final color = ok
        ? t.good
        : status.isEmpty
        ? t.secondary
        : t.danger;
    return Tooltip(
      message: status.isEmpty ? widget.label : status,
      child: RwAction(
        onPressed: _copy,
        focusNode: widget.focusNode,
        scale: false,
        ripple: false,
        child: Padding(
          padding: EdgeInsets.symmetric(horizontal: widget.caption ? 7 : 5),
          child: SizedBox(
            height: 24,
            child: Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                Icon(icon, size: widget.caption ? 12 : 14, color: color),
                if (widget.caption) ...[
                  const SizedBox(width: 5),
                  Text(
                    status.isEmpty ? '复制' : status,
                    style: TextStyle(
                      fontSize: t.captionSize,
                      color: color,
                      height: 1.25,
                    ),
                  ),
                ],
              ],
            ),
          ),
        ),
      ),
    );
  }
}

Widget _marked(String value, String query, TextStyle style) => Builder(
  builder: (context) => Text.rich(
    TextSpan(style: style, children: _highlight(value, query, context.rw)),
  ),
);

List<InlineSpan> _highlight(
  String text,
  String query,
  RwTokens t, [
  TextStyle? style,
]) {
  if (query.isEmpty) return [TextSpan(text: text, style: style)];
  final pieces = <InlineSpan>[];
  var start = 0;
  for (final m in RegExp(
    RegExp.escape(query),
    caseSensitive: false,
    unicode: true,
  ).allMatches(text)) {
    if (start < m.start)
      pieces.add(TextSpan(text: text.substring(start, m.start), style: style));
    pieces.add(
      TextSpan(
        text: m[0],
        style: (style ?? const TextStyle()).copyWith(
          backgroundColor: t.warn.withValues(alpha: .32),
          color: t.text,
        ),
      ),
    );
    start = m.end;
  }
  if (start < text.length)
    pieces.add(TextSpan(text: text.substring(start), style: style));
  return pieces;
}
