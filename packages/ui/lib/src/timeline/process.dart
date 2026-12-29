part of 'conversation.dart';

IconData _icon(String kind) => switch (kind) {
  'command' => LucideIcons.terminal,
  'program' => LucideIcons.codeXml,
  'thinking' => LucideIcons.sparkles,
  'read' => LucideIcons.file,
  'search' => LucideIcons.search,
  'edit' => LucideIcons.fileDiff,
  'event' => LucideIcons.activity,
  _ => LucideIcons.wrench,
};

class _Chevron extends StatelessWidget {
  const _Chevron(this.open, {this.size = 12});
  final bool open;
  final double size;
  @override
  Widget build(BuildContext context) => AnimatedRotation(
    key: ValueKey(context.rw.reducedMotion),
    turns: open ? 0.25 : 0,
    duration: context.rw.fast,
    curve: RwTokens.quickCurve,
    child: Icon(LucideIcons.chevronRight, size: size),
  );
}

class _Reveal extends StatelessWidget {
  const _Reveal({required this.child, this.group = false});
  final Widget child;
  final bool group;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    if (t.reducedMotion) return child;
    return TweenAnimationBuilder<double>(
      duration: group ? t.panel : t.fast,
      curve: group ? RwTokens.panelCurve : RwTokens.quickCurve,
      tween: Tween(begin: 0, end: 1),
      builder: (context, v, child) => Opacity(
        opacity: v,
        child: Transform.translate(
          offset: Offset(0, 4 * (v - 1)),
          child: child,
        ),
      ),
      child: child,
    );
  }
}

extension _Processes on _ConversationState {
  Widget _line({
    required String text,
    required IconData icon,
    required bool open,
    required Color color,
    String trailing = '',
    bool flowing = false,
    Color? statusColor,
    void Function(BuildContext button)? toggle,
  }) {
    final t = pane.rw;
    final label = Text(
      text,
      maxLines: 1,
      overflow: TextOverflow.ellipsis,
      style: TextStyle(
        color: color,
        fontSize: t.bodySize - 2,
        fontFamily: t.font,
        fontFamilyFallback: RwTokens.fallback,
        fontWeight: FontWeight.w400,
        letterSpacing: 0,
        fontFeatures: const [FontFeature('palt')],
        height: 1.46,
      ),
    );
    final row = Padding(
      padding: const EdgeInsets.fromLTRB(2, 3, 6, 3),
      child: Row(
        mainAxisSize: MainAxisSize.min,
        children: [
          if (toggle != null) ...[_Chevron(open), const SizedBox(width: 6)],
          Icon(icon, size: 13, color: color),
          const SizedBox(width: 6),
          Flexible(
            child: flowing
                ? Semantics(
                    label: '工具执行中',
                    child: RwToolFlow(child: label),
                  )
                : label,
          ),
          if (trailing.isNotEmpty) ...[
            const SizedBox(width: 6),
            Flexible(
              child: Text(
                trailing,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  color: statusColor ?? t.muted,
                  fontSize: t.captionSize,
                  height: 1.45,
                ),
              ),
            ),
          ],
        ],
      ),
    );
    if (toggle == null) return row;
    return Builder(
      builder: (context) => SelectionContainer.disabled(
        child: Semantics(
          container: true,
          expanded: open,
          child: RwAction(
            onPressed: () => toggle(context),
            ripple: false,
            scale: false,
            foreground: color,
            child: row,
          ),
        ),
      ),
    );
  }

  Widget _process(TimelineGroup group, String query) {
    final t = pane.rw, steps = group.steps;
    final single = steps.length == 1;
    final collapsed =
        !single &&
        !(_expanded[group.id] ??
            (!group.defaultCollapsed ||
                steps.any((s) => _expanded[s.id] == true)));
    final list = collapsed ? steps.where((s) => s.attention).toList() : steps;
    final page = (_pages[group.id] ?? 0).clamp(
      0,
      math.max<int>(0, (list.length - 1) ~/ 32),
    );
    final start = page * 32, end = math.min(start + 32, list.length);
    // Scope nesting to this visible page. An older parent can be outside the
    // loaded window or hidden by a filter. Keep orphaned results reachable.
    final depths = <String, ({String root, int depth})>{};
    double indent(TimelineStep step) {
      if (step.executionId.isEmpty) return 0;
      final parent = depths[step.parentId];
      final nested = parent != null && step.rootId == parent.root;
      final depth = nested ? math.min(parent.depth + 1, 3) : 0;
      depths[step.executionId] = (
        root: nested ? parent.root : step.executionId,
        depth: depth,
      );
      return depth * 14.0;
    }

    final contents = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      children: [
        if (list.length > 32)
          Builder(
            builder: (context) => Row(
              mainAxisSize: MainAxisSize.min,
              children: [
                RwIconButton(
                  icon: LucideIcons.chevronUp,
                  tooltip: '上一组步骤',
                  extent: 26,
                  onPressed: page <= 0
                      ? null
                      : () => _disclose(
                          context,
                          () => _pages[group.id] = page - 1,
                        ),
                ),
                Text(
                  '${start + 1}–$end / ${list.length}',
                  style: TextStyle(color: t.muted, fontSize: t.captionSize),
                ),
                RwIconButton(
                  icon: LucideIcons.chevronDown,
                  tooltip: '下一组步骤',
                  extent: 26,
                  onPressed: end == list.length
                      ? null
                      : () => _disclose(
                          context,
                          () => _pages[group.id] = page + 1,
                        ),
                ),
              ],
            ),
          ),
        for (int i = start; i < end; i++)
          Padding(
            key: ValueKey(list[i].id),
            padding: EdgeInsets.only(
              left: indent(list[i]),
              top: i == start ? 0 : 3,
            ),
            child: _step(list[i], query),
          ),
      ],
    );
    return Padding(
      padding: const EdgeInsets.only(left: 2),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        children: [
          if (!single)
            _line(
              text: group.summary,
              icon: _icon(steps.first.kind),
              open: !collapsed,
              color: group.hasError ? t.danger : t.muted,
              toggle: (button) => _disclose(button, () {
                _expanded[group.id] = collapsed;
                _pages.remove(group.id);
              }),
            ),
          if (single)
            contents
          else if (list.isNotEmpty)
            _Reveal(
              group: true,
              child: Container(
                margin: const EdgeInsets.only(left: 7, top: 4),
                padding: const EdgeInsets.only(left: 16),
                decoration: BoxDecoration(
                  border: Border(left: BorderSide(color: t.border)),
                ),
                child: contents,
              ),
            ),
        ],
      ),
    );
  }

  Widget _step(TimelineStep step, String query) {
    final t = pane.rw, detail = step.hasDetail;
    final open =
        detail && (_expanded[step.id] ?? (step.attention && !step.flowing));
    final tone = step.error
        ? t.danger
        : step.active
        ? t.accentBright
        : step.status == 'completed'
        ? t.good
        : t.muted;
    final suffix = [
      if (step.durationMs != null) '${step.durationMs} ms',
      if (!step.live && !step.flowing && step.status != 'completed')
        step.statusLabel,
      if (!detail && step.unavailable.isNotEmpty) step.unavailable,
    ].join(' · ');
    return Builder(
      builder: (context) {
        if (_selectedStep == step.id) {
          WidgetsBinding.instance.addPostFrameCallback((_) {
            if (!mounted || !context.mounted || _selectedStep != step.id)
              return;
            _selectedStep = null;
            final rect = _bounds(context), p = _position;
            if (rect != null &&
                p != null &&
                (rect.top < 0 || rect.bottom > p.viewportDimension)) {
              _move(p.pixels + rect.top - (_searching ? 62 : 12));
            }
          });
        }
        return Column(
          crossAxisAlignment: CrossAxisAlignment.start,
          children: [
            _line(
              text: step.summary,
              flowing: step.flowing,
              icon: _icon(step.kind),
              open: open,
              color: t.muted,
              trailing: suffix,
              statusColor: step.attention ? tone : t.muted,
              toggle: detail
                  ? (button) =>
                        _disclose(button, () => _expanded[step.id] = !open)
                  : null,
            ),
            if (open)
              Padding(
                padding: const EdgeInsets.only(top: 6),
                child: _Reveal(
                  child: step.live && step.kind == 'thinking'
                      ? Padding(
                          padding: const EdgeInsets.only(left: 20),
                          child: _marked(
                            step.detail,
                            query,
                            TextStyle(fontSize: _codeSize(t), color: t.muted),
                          ),
                        )
                      : _detail(step, t, tone, query),
                ),
              ),
          ],
        );
      },
    );
  }

  Widget _detail(TimelineStep step, RwTokens t, Color tone, String query) {
    final small = TextStyle(
      fontSize: t.captionSize,
      color: t.secondary,
      height: 1.55,
    );
    final shell = step.kind == 'command' && step.tool;
    final title = shell
        ? 'Shell · ${step.name}'
        : step.kind == 'command'
        ? '命令内容'
        : step.name;
    Widget note(String text) => Padding(
      padding: const EdgeInsets.fromLTRB(12, 5, 12, 4),
      child: Text(text, style: small),
    );
    Widget log(
      String label,
      String text, {
      bool error = false,
      bool diff = false,
    }) => Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (label.isNotEmpty) note(label),
        _Log(
          text: text,
          query: query,
          error: error,
          diff: diff,
          copy: config.onCopy,
        ),
      ],
    );
    return DecoratedBox(
      decoration: BoxDecoration(
        color: t.shell,
        border: Border.all(color: t.border),
        borderRadius: BorderRadius.circular(12),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Container(
            padding: const EdgeInsets.symmetric(vertical: 6, horizontal: 12),
            decoration: BoxDecoration(
              border: Border(bottom: BorderSide(color: t.border)),
            ),
            child: Row(
              children: [
                Expanded(
                  child: Text(
                    title,
                    style: small.copyWith(fontWeight: FontWeight.w600),
                  ),
                ),
                if (step.durationMs != null)
                  Text('${step.durationMs} ms', style: small),
              ],
            ),
          ),
          if (shell && step.commandLine.isNotEmpty)
            log('', r'$ ' + step.commandLine),
          if (!step.commandOnly && step.argsFormatted.isNotEmpty)
            log('参数', step.argsFormatted)
          else if (step.argsRestricted)
            note('参数受限'),
          if (step.detail.isNotEmpty) log('', step.detail),
          if (step.diff.isNotEmpty)
            log(
              step.firstLine == null ? '文件差异' : '文件差异（首变更行 L${step.firstLine}）',
              step.diff,
              diff: true,
            ),
          if (step.output.isNotEmpty) _Reveal(child: log('输出', step.output)),
          if (step.note.isNotEmpty) note(step.note),
          if (step.errorText.isNotEmpty) log('错误', step.errorText, error: true),
          if (step.outputRestricted) note('输出受限'),
          if (step.flowing)
            const SizedBox(height: 7)
          else
            Padding(
              padding: const EdgeInsets.fromLTRB(12, 5, 12, 7),
              child: Text(
                step.statusLabel,
                style: small.copyWith(color: tone),
                textAlign: TextAlign.end,
              ),
            ),
        ],
      ),
    );
  }
}

/// Tool logs and diffs have a bounded, independently scrollable viewport.
/// Parsing and coloring are limited to the visible source window.
class _Log extends StatelessWidget {
  const _Log({
    required this.text,
    required this.query,
    required this.copy,
    this.diff = false,
    this.error = false,
  });
  final String text, query;
  final Future<void> Function(String)? copy;
  final bool diff, error;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final lines = text.split('\n');
    final style = TextStyle(
      fontFamily: t.mono,
      fontSize: _codeSize(t),
      height: 1.55,
      color: error ? t.danger : t.text,
      fontFamilyFallback: RwTokens.fallback,
    );
    Widget chunk(int i) {
      final part = lines.skip(i * 16).take(16);
      if (!diff) return _marked(part.join('\n'), query, style);
      return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          for (final line in part)
            Builder(
              builder: (context) {
                final tone = line.startsWith('@@')
                    ? t.accentBright
                    : line.startsWith('+')
                    ? t.good
                    : line.startsWith('-')
                    ? t.danger
                    : null;
                return ColoredBox(
                  color: tone?.withValues(alpha: .11) ?? Colors.transparent,
                  child: Padding(
                    padding: const EdgeInsets.symmetric(horizontal: 10),
                    child: _marked(
                      line,
                      query,
                      style.copyWith(color: tone ?? t.text),
                    ),
                  ),
                );
              },
            ),
        ],
      );
    }

    final padding = EdgeInsets.symmetric(
      horizontal: diff ? 0 : 12,
      vertical: diff ? 7 : 10,
    );
    final large = lines.length > 16 || text.length > 2048;
    final content = ConstrainedBox(
      constraints: const BoxConstraints(maxHeight: 260),
      child: large
          ? RwScrollArea(
              builder: (wheel) => ListView.builder(
                controller: wheel,
                primary: false,
                shrinkWrap: true,
                padding: padding,
                itemCount: (lines.length + 15) ~/ 16,
                itemBuilder: (context, i) => chunk(i),
              ),
            )
          : RwScrollView(padding: padding, child: chunk(0)),
    );
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (large && copy != null)
          Align(
            alignment: Alignment.centerRight,
            child: _Copy(
              text: text,
              copy: copy!,
              label: '复制完整内容',
              caption: true,
            ),
          ),
        content,
      ],
    );
  }
}
