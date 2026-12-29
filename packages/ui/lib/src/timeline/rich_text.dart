part of 'conversation.dart';

class _RichBlock extends StatelessWidget {
  const _RichBlock({
    super.key,
    required this.doc,
    required this.index,
    required this.query,
    required this.short,
    required this.streaming,
    required this.copy,
    required this.link,
  });
  final ReadingDocument doc;
  final int index;
  final bool short, streaming;
  final String query;
  final Future<void> Function(String)? copy;
  final ValueChanged<String> link;
  ReadingBlock get block => doc.blocks[index];

  InlineSpan _path(FileReference ref, RwTokens t) {
    final label = Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Icon(
          ref.path.endsWith('.md')
              ? LucideIcons.fileText
              : LucideIcons.fileCode,
          size: 12,
          color: t.accentBright,
        ),
        const SizedBox(width: 4),
        Flexible(
          child: Text(
            ref.caption,
            style: TextStyle(
              fontFamily: t.mono,
              color: t.accentBright,
              fontSize: t.bodySize * .86,
              height: 1.45,
            ),
          ),
        ),
      ],
    );
    return WidgetSpan(
      alignment: PlaceholderAlignment.middle,
      child: Tooltip(
        message: copy == null ? ref.path : '复制路径 · ${ref.path}',
        child: copy == null
            ? label
            : _PathAction(reference: ref, copy: copy!, child: label),
      ),
    );
  }

  InlineSpan _link(String title, String value, RwTokens t) => WidgetSpan(
    alignment: PlaceholderAlignment.middle,
    child: Tooltip(
      message: value,
      child: RwAction(
        scale: false,
        ripple: false,
        onPressed: () => link(value),
        child: Text(
          title,
          style: TextStyle(
            fontSize: t.bodySize,
            height: 1.4,
            color: t.accentBright,
          ),
        ),
      ),
    ),
  );

  Iterable<InlineSpan> _plain(String text, RwTokens t) sync* {
    if (!text.contains('/') && !text.contains('[')) {
      yield* _highlight(text, query, t);
      return;
    }
    int from = 0;
    for (final m in inlineTargets.allMatches(text)) {
      final url = m[4]?.replaceFirst(RegExp(r'[.,;:!?。，；：！？]+$'), '');
      final ref = url == null
          ? FileReference.parse(m[1] ?? m[2] ?? m[3]!)
          : null;
      if (ref == null && (url == null || !httpLink(url))) continue;
      yield* _highlight(text.substring(from, m.start), query, t);
      if (ref != null) {
        yield _path(ref, t);
        from = m.end;
      } else {
        yield _link(url!, url, t);
        from = m.start + url.length;
      }
    }
    yield* _highlight(text.substring(from), query, t);
  }

  Iterable<InlineSpan> _inline(
    List<md.Node> nodes,
    RwTokens t, [
    int depth = 0,
  ]) sync* {
    for (final node in nodes) {
      if (node is! md.Element || depth >= 16) {
        yield* _plain(node.textContent, t);
        continue;
      }
      final value = node.textContent;
      if (node.tag == 'code') {
        yield* _highlight(
          value,
          query,
          t,
          TextStyle(
            fontFamily: t.mono,
            fontSize: t.bodySize * .88,
            backgroundColor: t.l1,
            color: t.text,
          ),
        );
      } else if (node.tag == 'br') {
        yield const TextSpan(text: '\n');
      } else if (node.tag == 'a' || node.tag == 'img') {
        final target = node.attributes['href'] ?? node.attributes['src'] ?? '';
        final title = node.attributes['alt'] ?? value;
        if (httpLink(target)) {
          yield _link(title.isEmpty ? target : title, target, t);
        } else {
          final ref = FileReference.parse(target, title);
          if (ref != null &&
              (target.startsWith('file://') ||
                  ref.path.contains(RegExp(r'\.[a-zA-Z0-9]{1,10}$')))) {
            yield _path(ref, t);
          } else {
            yield* _highlight(title, query, t);
          }
        }
      } else {
        final style = switch (node.tag) {
          'strong' => const TextStyle(fontWeight: FontWeight.w600),
          'em' => const TextStyle(fontStyle: FontStyle.italic),
          'del' => const TextStyle(decoration: TextDecoration.lineThrough),
          _ => null,
        };
        yield TextSpan(
          style: style,
          children: _inline(node.children ?? [], t, depth + 1).toList(),
        );
      }
    }
  }

  Widget _body(String text, RwTokens t, TextStyle style, {bool caret = false}) {
    if (!caret &&
        query.isEmpty &&
        block.inlineNodes == null &&
        ReadingDocument.isPlain(text)) {
      return Text(text, style: style);
    }
    final span = TextSpan(
      style: style,
      children: _inline(block.inlineNodes ?? doc.inline(text), t).toList(),
    );
    return caret && text.isNotEmpty
        ? _StreamTail(span, background: t.l0)
        : Text.rich(span);
  }

  Widget _table(RwTokens t, ReadingBlock b) {
    return _Surface(
      t: t,
      first: b.first,
      last: b.last,
      color: t.l0,
      child: LayoutBuilder(
        builder: (context, box) {
          final cols = b.level;
          final size = t.bodySize - 2;
          final width = math.max(
            box.maxWidth / cols,
            size * (cols >= 5 ? 6.5 : 5) + 22,
          );
          final rows = b.rows;
          return RwScrollView(
            scrollDirection: Axis.horizontal,
            child: Column(
              crossAxisAlignment: CrossAxisAlignment.start,
              children: [
                for (final (i, row) in rows.indexed)
                  Container(
                    decoration: BoxDecoration(
                      color: i == 0 && b.first ? t.l1 : null,
                      border: i == rows.length - 1 && b.last
                          ? null
                          : Border(bottom: BorderSide(color: t.border)),
                    ),
                    child: Row(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [
                        for (int j = 0; j < cols; j++)
                          SizedBox(
                            width: width,
                            child: Padding(
                              padding: const EdgeInsets.symmetric(
                                horizontal: 11,
                                vertical: 7,
                              ),
                              child: _body(
                                j < row.length ? row[j] : '',
                                t,
                                TextStyle(
                                  fontSize: size,
                                  color: t.text,
                                  height: short ? 1.55 : 1.75,
                                  fontWeight: i == 0 && b.first
                                      ? FontWeight.w600
                                      : FontWeight.w400,
                                ),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
              ],
            ),
          );
        },
      ),
    );
  }

  Widget _codeText(RwTokens t, ReadingBlock b) {
    final span = TextSpan(
      style: TextStyle(
        fontFamily: t.mono,
        fontSize: _codeSize(t),
        height: 1.55,
        color: t.text,
        fontFamilyFallback: RwTokens.fallback,
      ),
      children: _syntax(b.text, t, query),
    );
    return streaming && !b.closed && b.text.isNotEmpty
        ? _StreamTail(span, background: t.code, wrap: false)
        : Text.rich(span, softWrap: false);
  }

  Widget _code(RwTokens t, ReadingBlock b) {
    return _Surface(
      t: t,
      first: b.first,
      last: b.last,
      color: t.code,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (b.first)
            SelectionContainer.disabled(
              child: Container(
                padding: const EdgeInsets.fromLTRB(12, 5, 10, 5),
                decoration: BoxDecoration(
                  border: Border(bottom: BorderSide(color: t.border)),
                ),
                child: Row(
                  children: [
                    Expanded(
                      child: Text(
                        b.language.isEmpty ? 'code' : b.language.toLowerCase(),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis,
                        style: TextStyle(
                          fontFamily: t.mono,
                          fontSize: t.captionSize,
                          color: t.muted,
                          height: 1.3,
                        ),
                      ),
                    ),
                    if (copy != null)
                      _Copy(
                        text: b.source!,
                        copy: copy!,
                        label: '复制代码',
                        caption: true,
                      )
                    else
                      const SizedBox(height: 24),
                  ],
                ),
              ),
            ),
          RwScrollView(
            scrollDirection: Axis.horizontal,
            padding: EdgeInsets.fromLTRB(
              13,
              b.first ? 11 : 0,
              13,
              b.last ? 11 : 0,
            ),
            child: _codeText(t, b),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw, b = block;
    final heading = b.kind == 'heading';
    final size = heading
        ? t.bodySize *
              const [1.0, 1.4, 1.267, 1.133, 1.067, 1.067, 1.067][b.level]
        : t.bodySize;
    final style = TextStyle(
      color: b.quote > 0 ? t.secondary : t.text,
      fontSize: size,
      height: heading
          ? 1.35
          : short
          ? 1.55
          : 1.75,
      fontWeight: heading ? FontWeight.w600 : FontWeight.w400,
    );
    Widget content;
    switch (b.kind) {
      case 'code':
        content = _code(t, b);
      case 'table':
        content = _table(t, b);
      case 'hr':
        content = ColoredBox(color: t.border, child: const SizedBox(height: 1));
      case 'item':
        content = Padding(
          padding: EdgeInsets.only(left: b.indent * 14),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              SizedBox(
                width: math.max(20.0, b.marker.length * size * .62),
                child: b.marker == '•'
                    ? SizedBox(
                        height: size * style.height!,
                        child: Align(
                          alignment: const Alignment(-.6, 0),
                          child: Container(
                            width: size / 3,
                            height: size / 3,
                            decoration: BoxDecoration(
                              shape: BoxShape.circle,
                              color: style.color,
                            ),
                          ),
                        ),
                      )
                    : Text(b.marker, style: style),
              ),
              Expanded(child: _body(b.text, t, style, caret: streaming)),
            ],
          ),
        );
      default:
        content = Semantics(
          header: heading,
          child: _body(b.text, t, style, caret: streaming),
        );
    }
    if (b.quote > 0) {
      content = Container(
        padding: EdgeInsets.fromLTRB(
          12 + math.min(4, b.quote - 1) * 6,
          4,
          0,
          4,
        ),
        decoration: BoxDecoration(
          border: Border(left: BorderSide(width: 2.5, color: t.accent)),
        ),
        child: content,
      );
    }
    return Padding(
      padding: EdgeInsets.only(
        top: b.gap(index == 0 ? null : doc.blocks[index - 1]),
        bottom:
            b.kind == 'item' &&
                (index == doc.blocks.length - 1 ||
                    doc.blocks[index + 1].kind != 'item')
            ? 3
            : 0,
      ),
      child: content,
    );
  }
}

class _Surface extends StatelessWidget {
  const _Surface({
    required this.t,
    required this.first,
    required this.last,
    required this.color,
    required this.child,
  });
  final RwTokens t;
  final bool first, last;
  final Color color;
  final Widget child;
  @override
  Widget build(BuildContext context) {
    final radius = BorderRadius.vertical(
      top: Radius.circular(first ? 12 : 0),
      bottom: Radius.circular(last ? 12 : 0),
    );
    // Use one outer clip; separate chunks must not introduce horizontal rules.
    final side = BorderSide(color: t.border);
    return ClipRRect(
      borderRadius: radius,
      child: DecoratedBox(
        decoration: BoxDecoration(color: color, borderRadius: radius),
        child: DecoratedBox(
          position: DecorationPosition.foreground,
          decoration: BoxDecoration(
            borderRadius: radius,
            border: Border(
              left: side,
              right: side,
              top: first ? side : BorderSide.none,
              bottom: last ? side : BorderSide.none,
            ),
          ),
          child: Padding(
            padding: EdgeInsets.fromLTRB(1, first ? 1 : 0, 1, last ? 1 : 0),
            child: child,
          ),
        ),
      ),
    );
  }
}

class _PathAction extends StatefulWidget {
  const _PathAction({
    required this.reference,
    required this.copy,
    required this.child,
  });
  final FileReference reference;
  final Future<void> Function(String) copy;
  final Widget child;
  @override
  State<_PathAction> createState() => _PathActionState();
}

class _PathActionState extends State<_PathAction> {
  Timer? reset;
  String status = '';
  @override
  void dispose() {
    reset?.cancel();
    super.dispose();
  }

  Future<void> _copy() async {
    String next;
    try {
      await widget.copy(widget.reference.path);
      next = '已复制路径';
    } catch (_) {
      next = '无法复制路径';
    }
    if (!mounted) return;
    setState(() => status = next);
    reset?.cancel();
    reset = Timer(const Duration(milliseconds: 1500), () {
      if (mounted) setState(() => status = '');
    });
  }

  @override
  Widget build(BuildContext context) => RwAction(
    onPressed: _copy,
    ripple: false,
    scale: false,
    child: status.isEmpty
        ? widget.child
        : Text(status, style: TextStyle(color: context.rw.accentBright)),
  );
}

final _lexeme = RegExp(
  r'''//[^\n]*|#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`[^`\n]*`|\b(?:class|const|final|var|let|def|fn|function|return|for|in|of|while|if|else|break|continue|switch|case|default|export|import|from|as|async|await|true|false|null|try|catch|throw|new|void|public|private|type|interface|struct|enum|package|use|pub|mut|async|int|String|bool|double|static|extends|impl|match|yield|this|with|and|not|or|SELECT|FROM|WHERE|INSERT|INTO|UPDATE|DELETE|[0-9]+(?:\.[0-9]+)?)\b''',
);
List<InlineSpan> _syntax(String text, RwTokens t, String query) {
  if (query.isNotEmpty || text.length > 32768)
    return _highlight(text, query, t);
  final spans = <InlineSpan>[];
  int start = 0;
  for (final match in _lexeme.allMatches(text)) {
    if (spans.length >= 1400) break;
    if (start < match.start)
      spans.add(TextSpan(text: text.substring(start, match.start)));
    final token = match[0]!;
    final color = switch (token[0]) {
      '#' || '/' => t.muted,
      '"' || "'" || '`' => t.good,
      _ => token.codeUnitAt(0) <= 57 ? t.warn : t.accentBright,
    };
    spans.add(
      TextSpan(
        text: token,
        style: TextStyle(color: color),
      ),
    );
    start = match.end;
  }
  if (start < text.length) spans.add(TextSpan(text: text.substring(start)));
  return spans;
}
