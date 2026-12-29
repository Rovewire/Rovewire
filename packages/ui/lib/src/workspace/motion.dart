part of 'panel.dart';

bool _still(BuildContext context) =>
    context.rw.reducedMotion || MediaQuery.disableAnimationsOf(context);

/// Keep row sizes fixed. Replacing an active implicit animation with a static
/// transform also stops it when the accessibility setting changes mid-turn.
Widget _disclosure(BuildContext context, bool expanded, Widget child) {
  if (_still(context)) {
    return Transform.rotate(angle: expanded ? math.pi / 2 : 0, child: child);
  }
  final t = context.rw;
  return AnimatedRotation(
    turns: expanded ? .25 : 0,
    duration: expanded ? t.fast : t.exit,
    curve: RwTokens.quickCurve,
    child: child,
  );
}

/// Only the incoming subtree is mounted. A switched binding, closed diff or
/// hidden file must never survive as an outgoing transition.
class _Arrival extends StatefulWidget {
  const _Arrival({
    required this.target,
    required this.child,
    this.quick = false,
    this.onMount = false,
    this.reverse = false,
  });
  final Object target;
  final Widget child;
  final bool quick, onMount, reverse;

  @override
  State<_Arrival> createState() => _ArrivalState();
}

class _ArrivalState extends State<_Arrival>
    with SingleTickerProviderStateMixin {
  late final _progress = AnimationController(vsync: this, value: 1);
  bool _first = true;
  Offset _from = Offset.zero;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_still(context)) {
      _progress.value = 1;
    } else if (_first && widget.onMount) {
      _enter();
    }
    _first = false;
  }

  @override
  void didUpdateWidget(_Arrival old) {
    super.didUpdateWidget(old);
    if (widget.target != old.target && !_still(context)) _enter();
  }

  void _enter() {
    // Successive changes continue from the current presentation position.
    // Never queue a second transition behind a previous user action.
    final t = context.rw;
    if (!_progress.isAnimating) {
      _from = widget.quick
          ? const Offset(0, -4)
          : Offset(widget.reverse ? -12 : 12, 0);
      _progress.value = 0;
    }
    _progress.animateTo(
      1,
      duration: (widget.quick ? t.fast : t.panel) * (1 - _progress.value),
      curve: widget.quick ? RwTokens.quickCurve : RwTokens.panelCurve,
    );
  }

  @override
  void dispose() {
    _progress.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ClipRect(
    child: _Travel(progress: _progress, from: _from, child: widget.child),
  );
}

/// A transform in logical pixels lets the slot take its final size immediately.
class _Travel extends StatelessWidget {
  const _Travel({
    required this.progress,
    required this.from,
    required this.child,
  });
  final Animation<double> progress;
  final Offset from;
  final Widget child;

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: progress,
    child: child,
    builder: (_, content) => Transform.translate(
      offset: from * (1 - progress.value),
      transformHitTests: false,
      child: Opacity(
        opacity: progress.value,
        alwaysIncludeSemantics: true,
        child: content,
      ),
    ),
  );
}
