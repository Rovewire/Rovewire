part of 'conversation.dart';

/// The real text, selection and Markdown are always current. Only the newest
/// glyphs settle, without a placeholder that could wrap or enter the clipboard.
class _StreamTail extends StatefulWidget {
  const _StreamTail(this.span, {required this.background, this.wrap = true});
  final TextSpan span;
  final Color background;
  final bool wrap;

  @override
  State<_StreamTail> createState() => _StreamTailState();
}

class _StreamTailState extends State<_StreamTail>
    with SingleTickerProviderStateMixin {
  late final _settle = AnimationController(vsync: this, value: 1);
  final _text = GlobalKey();
  late String _plain = widget.span.toPlainText(includeSemanticsLabels: false);
  int _from = 0;
  Duration _duration = Duration.zero;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final t = context.rw;
    _duration =
        !TickerMode.valuesOf(context).enabled ||
            MediaQuery.maybeDisableAnimationsOf(context) == true ||
            t.highContrast
        ? Duration.zero
        : t.fast;
    if (_duration == Duration.zero && _settle.isAnimating) _settle.value = 1;
  }

  @override
  void didUpdateWidget(_StreamTail old) {
    super.didUpdateWidget(old);
    final next = widget.span.toPlainText(includeSemanticsLabels: false);
    if (next == _plain) return;
    final appended = next.startsWith(_plain);
    _from = math.max(_plain.length, next.length - 24);
    _plain = next;
    // Corrections and a completed Markdown delimiter replace the old content
    // immediately. Don't replay output or queue ticks when a producer is fast.
    if (!appended || _duration == Duration.zero) {
      _settle.value = 1;
    } else {
      _settle.duration = _duration;
      _settle.forward(from: 0);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Stack(
      fit: StackFit.passthrough,
      clipBehavior: Clip.none,
      children: [
        Text.rich(widget.span, key: _text, softWrap: widget.wrap),
        Positioned.fill(
          child: IgnorePointer(
            child: RepaintBoundary(
              child: CustomPaint(
                key: const ValueKey('stream-tail'),
                painter: _TailPainter(
                  _text,
                  _from,
                  _plain.length,
                  t.accentBright,
                  widget.background,
                  _settle,
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }

  @override
  void dispose() {
    _settle.dispose();
    super.dispose();
  }
}

class _TailPainter extends CustomPainter {
  _TailPainter(
    this.key,
    this.from,
    this.end,
    this.color,
    this.surface,
    this.phase,
  ) : super(repaint: phase);
  final GlobalKey key;
  final int from, end;
  final Color color, surface;
  final Animation<double> phase;

  @override
  void paint(Canvas canvas, Size size) {
    if (end == 0 || size.isEmpty) return;
    RenderParagraph? text;
    void locate(RenderObject child) {
      if (text != null) return;
      if (child is RenderParagraph) {
        text = child;
      } else {
        child.visitChildren(locate);
      }
    }

    final root = key.currentContext?.findRenderObject();
    if (root == null || !root.attached) return;
    locate(root);
    final paragraph = text;
    if (paragraph == null || !paragraph.hasSize) return;
    final remaining = 1 - Curves.easeOut.transform(phase.value);
    final paint = Paint();
    if (remaining > 0 && end > from) {
      paint.color = surface.withValues(alpha: .23 * remaining);
      for (final box in paragraph.getBoxesForSelection(
        TextSelection(baseOffset: from, extentOffset: end),
      )) {
        canvas.drawRect(box.toRect(), paint);
      }
    }
    final position = TextPosition(offset: end);
    final caret = paragraph.getOffsetForCaret(position, Rect.zero);
    final height = paragraph.getFullHeightForCaret(position);
    final x = paragraph.textDirection == TextDirection.rtl
        ? caret.dx - 4
        : caret.dx + 2;
    final rect = Rect.fromLTWH(x, caret.dy + height * .1, 2, height * .8);
    paint.color = color.withValues(alpha: .72 + .28 * remaining);
    canvas.drawRRect(
      RRect.fromRectAndRadius(rect, const Radius.circular(1)),
      paint,
    );
  }

  @override
  // Replacements of the same length can have different glyph widths.
  bool shouldRepaint(_TailPainter old) => true;
}
