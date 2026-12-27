import '../design/components.dart';

bool motionDisabled(BuildContext context) =>
    context.rw.reducedMotion ||
    MediaQuery.maybeDisableAnimationsOf(context) == true;

/// Only the paint transform and opacity change. The destination already has
/// its final constraints and accepts input throughout the transition.
class SettingsTransition extends StatelessWidget {
  const SettingsTransition({
    super.key,
    required this.progress,
    required this.child,
    this.side = false,
  });

  final Animation<double> progress;
  final Widget child;
  final bool side;

  @override
  Widget build(BuildContext context) {
    final reduced = motionDisabled(context);
    final curve = side ? RwTokens.panelCurve : RwTokens.quickCurve;
    final start = side ? const Offset(16, 0) : const Offset(0, 4);
    return AnimatedBuilder(
      animation: progress,
      child: child,
      builder: (_, child) {
        final value = reduced
            ? (progress.isForwardOrCompleted ? 1.0 : 0.0)
            : curve.transform(progress.value);
        return Opacity(
          opacity: value,
          child: Transform.translate(offset: start * (1 - value), child: child),
        );
      },
    );
  }
}

/// Retain the child tree when motion settings change. This matters for
/// focused inputs, active connection scans and temporary pairing flows.
class PanelEntrance extends StatefulWidget {
  const PanelEntrance({super.key, required this.child, this.side = false});
  final Widget child;
  final bool side;

  @override
  State<PanelEntrance> createState() => _PanelEntranceState();
}

class _PanelEntranceState extends State<PanelEntrance>
    with SingleTickerProviderStateMixin {
  late final _progress = AnimationController(vsync: this);

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (motionDisabled(context)) {
      _progress.value = 1;
    } else if (_progress.isDismissed) {
      final t = context.rw;
      _progress.duration = widget.side ? t.panel : t.fast;
      _progress.forward();
    }
  }

  @override
  void dispose() {
    _progress.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => SettingsTransition(
    progress: _progress,
    side: widget.side,
    child: widget.child,
  );
}

class SettingsPopupRoute<T> extends RawDialogRoute<T> {
  SettingsPopupRoute({
    required BuildContext owner,
    required RoutePageBuilder pageBuilder,
  }) : reverseTransitionDuration = motionDisabled(owner)
           ? Duration.zero
           : owner.rw.exit,
       super(
         barrierLabel: '取消',
         barrierColor: owner.rw.dark
             ? const Color(0x8006080c)
             : const Color(0x400f172a),
         transitionDuration: motionDisabled(owner)
             ? Duration.zero
             : owner.rw.fast,
         transitionBuilder: (_, animation, _, child) =>
             SettingsTransition(progress: animation, child: child),
         pageBuilder: pageBuilder,
       );

  @override
  final Duration reverseTransitionDuration;
}
