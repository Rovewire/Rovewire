import 'dart:math' as math;
import 'material.dart';
import 'tokens.dart';

export 'material.dart';
export 'package:lucide_icons_flutter/lucide_icons.dart' show LucideIcons;
export 'tokens.dart';
export 'scroll.dart';
export 'activity.dart';
export 'panel_motion.dart';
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

class _RwActionState extends State<RwAction> with TickerProviderStateMixin {
  // No per-action controller or centering matrix while the surface is idle.
  static final _identity = Matrix4.identity();
  bool _hover = false, _focus = false, _down = false;
  late RwTokens _tokens;
  bool _still = false;
  AnimationController? _scale, _wave;
  Offset _origin = Offset.zero;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _tokens = context.rw;
    _still =
        _tokens.reducedMotion ||
        MediaQuery.maybeDisableAnimationsOf(context) == true ||
        !TickerMode.valuesOf(context).enabled;
    if (_still) _resetMotion();
  }

  @override
  void didUpdateWidget(RwAction oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (widget.onPressed == null) _down = false;
    if (widget.onPressed == null || !widget.scale) _resetScale();
    if (widget.onPressed == null || !widget.ripple) _resetWave();
  }

  void _resetScale() {
    _scale?.dispose();
    _scale = null;
  }

  void _resetWave() {
    _wave?.dispose();
    _wave = null;
  }

  void _resetMotion() {
    _resetScale();
    _resetWave();
  }

  void _highlight(bool down) {
    if (!mounted || widget.onPressed == null || _down == down) return;
    setState(() => _down = down);
    if (_still || !widget.scale || (!down && _scale == null)) return;

    // Animate the painted scale itself. Reinterpreting a previous curve's
    // time through the new one would jump on every interrupted press.
    final scale = _scale ??= AnimationController(
      vsync: this,
      value: 1,
      lowerBound: RwTokens.pressedScale,
      upperBound: 1.004,
    );
    final settled = scale.animateTo(
      down ? RwTokens.pressedScale : 1,
      duration: down ? _tokens.press : _tokens.release,
      curve: down ? RwTokens.quickCurve : RwTokens.releaseCurve,
    );
    if (!down) {
      settled.then((_) {
        if (mounted && !_down && _scale == scale) setState(_resetScale);
      });
    }
  }

  void _start(TapDownDetails details) {
    if (_still || !widget.ripple || widget.onPressed == null) return;
    // Explicit ink also covers the small, filled send/stop control.
    if (widget.rippleColor == null && context.size!.longestSide <= 36) return;
    _origin = details.localPosition;
    final wave = _wave ??= AnimationController(vsync: this);
    wave.duration = _tokens.ripple;
    wave.forward(from: 0).then((_) {
      if (mounted && _wave == wave && wave.isCompleted) setState(_resetWave);
    });
  }

  @override
  void dispose() {
    _resetMotion();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final t = _tokens;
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
    if (widget.ripple) {
      content = CustomPaint(
        foregroundPainter: feedback == null
            ? null
            : _Ripple(
                feedback,
                _origin,
                widget.rippleColor ??
                    (t.dark
                        ? const Color(0x1fffffff)
                        : const Color(0x140f172a)),
              ),
        child: content,
      );
    }
    final surface = Material(
      animationDuration: Duration.zero,
      type: MaterialType.transparency,
      child: InkWell(
        onTap: widget.onPressed,
        onLongPress: widget.onLongPress,
        onTapDown: enabled && widget.ripple ? _start : null,
        onTapCancel: enabled && widget.ripple ? _resetWave : null,
        focusNode: widget.focusNode,
        autofocus: widget.autofocus,
        onHover: (v) {
          if (mounted && _hover != v) setState(() => _hover = v);
        },
        onFocusChange: (v) {
          if (mounted && _focus != v) setState(() => _focus = v);
        },
        onHighlightChanged: _highlight,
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
      child: !widget.scale
          ? surface
          : AnimatedBuilder(
              animation: _scale ?? kAlwaysCompleteAnimation,
              child: surface,
              builder: (_, child) {
                final scale = _scale?.value ?? 1;
                return Transform(
                  transform: scale == 1
                      ? _identity
                      : Matrix4.diagonal3Values(scale, scale, 1),
                  alignment: scale == 1 ? null : Alignment.center,
                  transformHitTests: false,
                  child: child,
                );
              },
            ),
    );
  }
}

class _Ripple extends CustomPainter {
  _Ripple(this.animation, this.origin, this.color) : super(repaint: animation);
  final Animation<double> animation;
  final Offset origin;
  final Color color;
  final _ink = Paint();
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
      _ink..color = color.withValues(alpha: color.a * (1 - t)),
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
