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
  });

  final Animation<double> progress;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final reduced = motionDisabled(context);
    const curve = RwTokens.quickCurve;
    const start = Offset(0, 4);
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

class SettingsPopupRoute<T> extends RawDialogRoute<T> {
  SettingsPopupRoute({
    required BuildContext owner,
    required RoutePageBuilder pageBuilder,
  }) : reverseTransitionDuration = motionDisabled(owner)
           ? Duration.zero
           : owner.rw.exit,
       super(
         barrierLabel: '取消',
         transitionDuration: motionDisabled(owner)
             ? Duration.zero
             : owner.rw.fast,
         transitionBuilder: (_, animation, _, child) =>
             SettingsTransition(progress: animation, child: child),
         pageBuilder: pageBuilder,
       );

  @override
  Color get barrierColor => navigator!.context.rw.dark
      ? const Color(0x8006080c)
      : const Color(0x400f172a);

  @override
  final Duration reverseTransitionDuration;
}
