import 'dart:math' as math;

import 'material.dart';
import 'tokens.dart';

/// Animated only while mounted in an active, motion-enabled view.
class RwRunningRing extends StatelessWidget {
  const RwRunningRing({super.key, this.size = 13});
  final double size;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final ring = CustomPaint(
      size: Size.square(size),
      painter: _RingPainter(t.secondary),
    );
    return Semantics(
      label: '运行中',
      child: t.reducedMotion
          ? ring
          : _Loop(
              period: const Duration(milliseconds: 1260),
              builder: (phase, child) =>
                  RotationTransition(turns: phase, child: child),
              child: ring,
            ),
    );
  }
}

class _RingPainter extends CustomPainter {
  const _RingPainter(this.color);
  final Color color;
  @override
  void paint(Canvas canvas, Size size) {
    final bounds = Offset.zero & size;
    final width = size.shortestSide * .14;
    final paint = Paint()
      ..style = PaintingStyle.stroke
      ..strokeWidth = width
      ..shader = SweepGradient(
        startAngle: 0,
        endAngle: 2 * math.pi,
        colors: [
          color.withValues(alpha: .19),
          color.withValues(alpha: .38),
          color,
          color.withValues(alpha: .19),
        ],
        stops: const [0, .48, .87, 1],
      ).createShader(bounds);
    canvas.drawOval(bounds.deflate(width / 2), paint);
  }

  @override
  bool shouldRepaint(_RingPainter old) => color != old.color;
}

/// A small highlight crosses just the tool name; no blur or layout animation.
class RwToolFlow extends StatelessWidget {
  const RwToolFlow({super.key, required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    if (t.reducedMotion) return child;
    final peak = Color.lerp(t.muted, t.text, .65)!;
    return _Loop(
      period: const Duration(milliseconds: 2400),
      builder: (phase, child) => AnimatedBuilder(
        animation: phase,
        child: child,
        builder: (context, child) {
          final center = phase.value * 3.6 - 1.8;
          return ShaderMask(
            blendMode: BlendMode.srcIn,
            shaderCallback: (bounds) => LinearGradient(
              begin: Alignment(center - .72, 0),
              end: Alignment(center + .72, 0),
              colors: [t.muted, peak, t.muted],
            ).createShader(bounds),
            child: child,
          );
        },
      ),
      child: child,
    );
  }
}

class _Loop extends StatefulWidget {
  const _Loop({
    required this.period,
    required this.builder,
    required this.child,
  });
  final Duration period;
  final Widget Function(Animation<double>, Widget) builder;
  final Widget child;
  @override
  State<_Loop> createState() => _LoopState();
}

class _LoopState extends State<_Loop> with SingleTickerProviderStateMixin {
  late final _phase = AnimationController(vsync: this, duration: widget.period)
    ..repeat();

  @override
  Widget build(BuildContext context) =>
      RepaintBoundary(child: widget.builder(_phase, widget.child));

  @override
  void dispose() {
    _phase.dispose();
    super.dispose();
  }
}
