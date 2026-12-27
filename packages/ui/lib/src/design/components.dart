import 'dart:math' as math;
import 'material.dart';
import 'tokens.dart';

export 'material.dart';
export 'package:lucide_icons_flutter/lucide_icons.dart' show LucideIcons;
export 'tokens.dart';
export 'agent_badge.dart';

/// Shared pointer, keyboard and screen-reader activation. The rounded clip
/// keeps feedback local even when a row touches the edge of the viewport.
class RwAction extends StatefulWidget {
  const RwAction({
    super.key,
    required this.child,
    required this.onPressed,
    this.onLongPress,
    this.selected = false,
    this.ripple = true,
    this.radius = 8,
    this.background,
    this.hoverColor,
    this.rippleColor,
    this.foreground,
    this.border,
    this.focusNode,
    this.autofocus = false,
    this.scale = true,
  });
  final Widget child;
  final VoidCallback? onPressed, onLongPress;
  final bool selected, ripple, autofocus, scale;
  final double radius;
  final Color? background, hoverColor, rippleColor, foreground, border;
  final FocusNode? focusNode;
  @override
  State<RwAction> createState() => _RwActionState();
}

class _RwActionState extends State<RwAction>
    with SingleTickerProviderStateMixin {
  bool _hover = false, _focus = false, _down = false;
  Offset _origin = Offset.zero;
  AnimationController? _wave;

  void _start(TapDownDetails details) {
    final t = context.rw;
    if (!widget.ripple || t.reducedMotion) return;
    _origin = details.localPosition;
    _wave ??= AnimationController(vsync: this);
    _wave!
      ..duration = t.ripple
      ..forward(from: 0);
  }

  @override
  void dispose() {
    _wave?.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final enabled = widget.onPressed != null;
    final pressed = _down && enabled;
    final background =
        widget.background ??
        (widget.selected ? t.accentSoft : Colors.transparent);
    final fill = enabled && (_hover || pressed)
        ? Color.alphaBlend(widget.hoverColor ?? t.hover, background)
        : background;
    final ring = (_focus && enabled) ? t.accentBright : widget.border;
    final radius = BorderRadius.circular(widget.radius);
    final fg = enabled ? widget.foreground ?? t.text : t.muted;
    Widget content = DefaultTextStyle.merge(
      style: TextStyle(color: fg),
      child: IconTheme.merge(
        data: IconThemeData(color: fg),
        child: widget.child,
      ),
    );
    if (!enabled)
      content = Opacity(opacity: t.highContrast ? 1 : .62, child: content);
    final feedback = _wave;
    if (feedback != null && widget.ripple && !t.reducedMotion) {
      content = CustomPaint(
        foregroundPainter: _Ripple(
          feedback,
          _origin,
          widget.rippleColor ??
              (t.dark ? const Color(0x1fffffff) : const Color(0x140f172a)),
        ),
        child: content,
      );
    }
    final surface = Material(
      type: MaterialType.transparency,
      child: InkWell(
        onTap: widget.onPressed,
        onLongPress: widget.onLongPress,
        onTapDown: enabled ? _start : null,
        focusNode: widget.focusNode,
        autofocus: widget.autofocus,
        onHover: (v) {
          if (mounted && _hover != v) setState(() => _hover = v);
        },
        onFocusChange: (v) {
          if (mounted && _focus != v) setState(() => _focus = v);
        },
        onHighlightChanged: (v) {
          if (mounted && _down != v) setState(() => _down = v);
        },
        borderRadius: radius,
        overlayColor: const WidgetStatePropertyAll(Colors.transparent),
        splashFactory: NoSplash.splashFactory,
        child: Container(
          decoration: BoxDecoration(color: fill, borderRadius: radius),
          foregroundDecoration: ring == null
              ? null
              : BoxDecoration(
                  borderRadius: radius,
                  border: Border.all(color: ring, width: _focus ? 1.5 : 1),
                ),
          clipBehavior: Clip.antiAlias,
          child: content,
        ),
      ),
    );
    return Semantics(
      button: true,
      enabled: enabled,
      selected: widget.selected ? true : null,
      child: !widget.scale || t.reducedMotion
          ? surface
          : AnimatedScale(
              duration: pressed ? t.press : t.release,
              scale: pressed ? .97 : 1,
              curve: pressed
                  ? RwTokens.quickCurve
                  : const Cubic(.34, 1.56, .64, 1),
              child: surface,
            ),
    );
  }
}

class _Ripple extends CustomPainter {
  _Ripple(this.animation, this.origin, this.color) : super(repaint: animation);
  final Animation<double> animation;
  final Offset origin;
  final Color color;
  @override
  void paint(Canvas canvas, Size size) {
    final t = animation.value;
    if (t >= 1 || t <= 0) return;
    final extent = Offset(
      math.max(origin.dx, size.width - origin.dx),
      math.max(origin.dy, size.height - origin.dy),
    ).distance;
    canvas.drawCircle(
      origin,
      extent * RwTokens.quickCurve.transform(t),
      Paint()..color = color.withValues(alpha: color.a * (1 - t)),
    );
  }

  @override
  bool shouldRepaint(_Ripple oldDelegate) =>
      oldDelegate.origin != origin ||
      oldDelegate.color != color ||
      oldDelegate.animation != animation;
}

class RwIconButton extends StatelessWidget {
  const RwIconButton({
    super.key,
    required this.icon,
    required this.tooltip,
    required this.onPressed,
    this.size = 16,
    this.extent = 32,
    this.selected = false,
    this.color,
    this.focusNode,
  });
  final IconData icon;
  final String tooltip;
  final VoidCallback? onPressed;
  final double size, extent;
  final bool selected;
  final Color? color;
  final FocusNode? focusNode;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Tooltip(
      message: tooltip,
      excludeFromSemantics: true,
      child: Semantics(
        label: tooltip,
        child: RwAction(
          onPressed: onPressed,
          selected: selected,
          focusNode: focusNode,
          ripple: false,
          foreground: color ?? (selected ? t.accentBright : t.secondary),
          child: SizedBox.square(
            dimension: extent,
            child: Center(child: Icon(icon, size: size)),
          ),
        ),
      ),
    );
  }
}

class RwButton extends StatelessWidget {
  const RwButton({
    super.key,
    required this.label,
    required this.onPressed,
    this.icon,
    this.primary = false,
    this.danger = false,
    this.compact = false,
    this.autofocus = false,
  });
  final String label;
  final IconData? icon;
  final VoidCallback? onPressed;
  final bool primary, danger, compact, autofocus;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final filled = primary && onPressed != null;
    final ink = filled
        ? (danger ? (t.dark ? Colors.black : Colors.white) : t.accentInk)
        : danger
        ? t.danger
        : t.text;
    return RwAction(
      onPressed: onPressed,
      autofocus: autofocus,
      background: filled ? (danger ? t.danger : t.accent) : t.l2,
      border: filled ? null : t.border2,
      foreground: ink,
      rippleColor: ink.withValues(alpha: filled ? .16 : .09),
      child: Container(
        constraints: BoxConstraints(minHeight: compact ? 28 : 34),
        padding: EdgeInsets.symmetric(
          horizontal: compact ? 9 : 12,
          vertical: 5,
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          mainAxisAlignment: MainAxisAlignment.center,
          children: [
            if (icon != null) ...[
              Icon(icon, size: compact ? 14 : 16),
              const SizedBox(width: 6),
            ],
            Flexible(
              child: Text(
                label,
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: compact ? t.uiSize - 1 : t.uiSize,
                  fontWeight: FontWeight.w500,
                  height: 1.35,
                ),
              ),
            ),
          ],
        ),
      ),
    );
  }
}
