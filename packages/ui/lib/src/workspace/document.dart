part of 'panel.dart';

class _Source extends StatelessWidget {
  const _Source({required this.file, required this.wrap, required this.path});
  final FilePreview file;
  final String path;
  final bool wrap;

  static final _syntax = RegExp(
    r'''//[^\n]*|#[^\n]*|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|\b(?:class|const|let|var|def|async|await|void|final|fn|import|return|if|else|while|from|in|function|export|enum|false|true|null|\d+)\b''',
  );

  List<InlineSpan> _spans(RwTokens t) {
    final text = file.content;
    if (file.truncated ||
        text.length > 32768 ||
        '\n'.allMatches(text).take(160).length >= 160 ||
        !RegExp(r'\.[a-z]+$', caseSensitive: false).hasMatch(path))
      return [TextSpan(text: text)];
    final spans = <InlineSpan>[];
    int start = 0;
    for (final hit in _syntax.allMatches(text)) {
      if (spans.length >= 1400) break;
      if (start < hit.start)
        spans.add(TextSpan(text: text.substring(start, hit.start)));
      final token = hit[0]!;
      spans.add(
        TextSpan(
          text: token,
          style: TextStyle(
            color: switch (token[0]) {
              '#' || '/' => t.muted,
              '"' || "'" => t.good,
              _ => t.accentBright,
            },
          ),
        ),
      );
      start = hit.end;
    }
    if (start < text.length) spans.add(TextSpan(text: text.substring(start)));
    return spans;
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final style = TextStyle(
      fontFamily: t.mono,
      fontSize: t.bodySize - 2,
      fontFamilyFallback: RwTokens.fallback,
      color: t.text,
      height: 1.7,
    );
    final count = '\n'.allMatches(file.content).take(5000).length + 1;
    final source = Text.rich(
      TextSpan(children: _spans(t), style: style),
      softWrap: wrap,
    );
    return SingleChildScrollView(
      primary: false,
      key: PageStorageKey(wrap ? 'wrap' : 'source'),
      padding: const EdgeInsets.fromLTRB(18, 16, 18, 32),
      child: wrap
          ? source
          : SingleChildScrollView(
              primary: false,
              scrollDirection: Axis.horizontal,
              key: const PageStorageKey('horizontal'),
              child: Row(
                crossAxisAlignment: CrossAxisAlignment.start,
                children: [
                  if (count <= 5000)
                    SelectionContainer.disabled(
                      child: ExcludeSemantics(
                        child: Padding(
                          padding: const EdgeInsets.only(right: 18),
                          child: Text(
                            List.generate(count, (i) => '${i + 1}').join('\n'),
                            textAlign: TextAlign.right,
                            style: style.copyWith(color: t.muted),
                          ),
                        ),
                      ),
                    ),
                  source,
                ],
              ),
            ),
    );
  }
}

/// Markdown shares the conversation parser. Links and embeds in an arbitrary
/// file remain selectable text. They never issue network or filesystem reads.
class _Markdown extends StatelessWidget {
  const _Markdown({
    required this.document,
    required this.panelWidth,
    this.onCopy,
  });
  final double panelWidth;
  final ReadingDocument document;
  final Future<void> Function(String)? onCopy;

  List<InlineSpan> _inline(
    List<md.Node> nodes,
    RwTokens t, [
    int depth = 0,
  ]) => [
    for (final node in nodes)
      if (node is! md.Element || depth == 16)
        TextSpan(text: node.textContent)
      else if (node.tag == 'br')
        const TextSpan(text: '\n')
      else if (node.tag == 'img')
        TextSpan(
          text: node.attributes['alt'] ?? '图片',
          style: TextStyle(color: t.secondary),
        )
      else
        TextSpan(
          style: switch (node.tag) {
            'strong' => const TextStyle(fontWeight: FontWeight.w600),
            'em' => const TextStyle(fontStyle: FontStyle.italic),
            'del' => const TextStyle(decoration: TextDecoration.lineThrough),
            'code' => TextStyle(
              fontFamily: t.mono,
              fontSize: t.bodySize * .88,
              backgroundColor: t.l1,
            ),
            'a' => TextStyle(color: t.accentBright),
            _ => null,
          },
          children: _inline(node.children ?? [], t, depth + 1),
        ),
  ];

  Widget _block(RwTokens t, ReadingBlock b) {
    final heading = b.kind == 'heading';
    final style = TextStyle(
      fontSize: heading
          ? t.bodySize *
                (b.level == 1
                    ? 1.4
                    : b.level == 2
                    ? 1.267
                    : 1.133)
          : t.bodySize,
      color: b.quote > 0 ? t.secondary : t.text,
      height: heading ? 1.35 : 1.65,
      fontWeight: heading ? FontWeight.w600 : FontWeight.w400,
    );
    Widget inline(String text) => Text.rich(
      TextSpan(style: style, children: _inline(document.inline(text), t)),
    );
    Widget content;
    switch (b.kind) {
      case 'hr':
        content = ColoredBox(color: t.border, child: const SizedBox(height: 1));
      case 'item':
        content = Padding(
          padding: EdgeInsets.only(left: b.indent * 14.0),
          child: Row(
            crossAxisAlignment: CrossAxisAlignment.start,
            children: [
              if (b.marker == '•')
                SizedBox(
                  width: math.max(20, t.bodySize * 1.33),
                  child: Text(
                    b.marker,
                    textAlign: TextAlign.center,
                    style: style,
                  ),
                )
              else
                Padding(
                  padding: const EdgeInsets.only(right: 5),
                  child: Text(b.marker, style: style),
                ),
              Expanded(child: inline(b.text)),
            ],
          ),
        );
      case 'table':
        content = SingleChildScrollView(
          primary: false,
          scrollDirection: Axis.horizontal,
          child: Table(
            border: TableBorder.all(color: t.border),
            defaultColumnWidth: const FixedColumnWidth(148),
            children: [
              for (final (i, row) in b.rows.indexed)
                TableRow(
                  decoration: BoxDecoration(
                    color: b.first && i == 0 ? t.l1 : t.l0,
                  ),
                  children: [
                    for (var k = 0; k < b.level; k++)
                      Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 10,
                          vertical: 6,
                        ),
                        child: inline(k < row.length ? row[k] : ''),
                      ),
                  ],
                ),
            ],
          ),
        );
      case 'code':
        content = Container(
          padding: EdgeInsets.fromLTRB(
            13,
            b.first ? 10 : 0,
            13,
            b.last ? 10 : 0,
          ),
          decoration: BoxDecoration(
            color: t.code,
            borderRadius: BorderRadius.vertical(
              top: Radius.circular(b.first ? 12 : 0),
              bottom: Radius.circular(b.last ? 12 : 0),
            ),
          ),
          child: Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (b.first && (b.language.isNotEmpty || onCopy != null))
                Row(
                  children: [
                    Expanded(
                      child: Text(
                        b.language,
                        style: TextStyle(
                          color: t.secondary,
                          fontSize: t.captionSize,
                        ),
                      ),
                    ),
                    if (onCopy != null && b.source != null)
                      _CopyCode(text: b.source!, copy: onCopy!),
                  ],
                ),
              SingleChildScrollView(
                primary: false,
                scrollDirection: Axis.horizontal,
                child: Text(
                  b.text,
                  style: style.copyWith(
                    fontSize: t.bodySize - 2,
                    fontFamily: t.mono,
                    height: 1.55,
                  ),
                ),
              ),
            ],
          ),
        );
      default:
        content = Semantics(header: heading, child: inline(b.text));
    }
    if (b.quote == 0) return content;
    return Container(
      padding: const EdgeInsets.only(left: 12),
      decoration: BoxDecoration(
        border: Border(left: BorderSide(color: t.accent, width: 2)),
      ),
      child: content,
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return LayoutBuilder(
      builder: (context, c) {
        final pad =
            math.max(0.0, (c.maxWidth - t.readingWidth) / 2) +
            (panelWidth * .035).clamp(16.0, 34.0);
        return ListView.builder(
          key: const PageStorageKey('markdown'),
          primary: false,
          padding: EdgeInsets.fromLTRB(pad, 18, pad, 42),
          itemCount: document.blocks.length,
          itemBuilder: (_, i) {
            final block = document.blocks[i];
            return Padding(
              padding: EdgeInsets.only(
                top: block.gap(i > 0 ? document.blocks[i - 1] : null),
              ),
              child: _block(t, block),
            );
          },
        );
      },
    );
  }
}

class _CopyCode extends StatefulWidget {
  const _CopyCode({required this.text, required this.copy});
  final String text;
  final Future<void> Function(String) copy;
  @override
  State<_CopyCode> createState() => _CopyCodeState();
}

class _CopyCodeState extends State<_CopyCode> {
  bool? _ok;
  @override
  Widget build(BuildContext context) => RwIconButton(
    icon: _ok == true ? LucideIcons.check : LucideIcons.copy,
    tooltip: _ok == null
        ? '复制代码'
        : _ok!
        ? '已复制'
        : '未能复制代码',
    onPressed: () async {
      try {
        await widget.copy(widget.text);
        if (mounted) setState(() => _ok = true);
      } catch (_) {
        if (mounted) setState(() => _ok = false);
      }
    },
  );
}
