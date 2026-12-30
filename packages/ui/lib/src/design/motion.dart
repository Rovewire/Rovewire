part of 'overlay.dart';

bool _reduceMotion(BuildContext context) {
  final theme = context.dependOnInheritedWidgetOfExactType<RwTheme>();
  return theme?.tokens.reducedMotion == true ||
      MediaQuery.maybeDisableAnimationsOf(context) == true ||
      !TickerMode.valuesOf(context).enabled;
}

Future<T?> showRwOverlay<T>({
  required BuildContext context,
  required String barrierLabel,
  required Color Function(RwTokens) barrierColor,
  required RoutePageBuilder pageBuilder,
  bool menu = false,
  bool rootNavigator = true,
}) {
  final t = context.rw;
  final still = _reduceMotion(context);
  return Navigator.of(context, rootNavigator: rootNavigator).push(
    _OverlayRoute<T>(
      menu: menu,
      barrierLabel: barrierLabel,
      barrierColorFor: barrierColor,
      transitionDuration: still ? Duration.zero : (menu ? t.fast : t.panel),
      reverseTransitionDuration: still
          ? Duration.zero
          : (menu ? t.exit : t.panelExit),
      pageBuilder: pageBuilder,
    ),
  );
}

/// The route, its barrier and the content share one progress value. An early
/// pop starts at the displayed value and covers only the remaining distance.
class _OverlayController extends AnimationController {
  _OverlayController({
    required super.vsync,
    required super.duration,
    required super.reverseDuration,
    required this.curve,
  });

  final Curve curve;

  @override
  TickerFuture forward({double? from}) {
    if (from != null) value = from;
    return animateTo(1, curve: curve);
  }

  @override
  TickerFuture reverse({double? from}) {
    if (from != null) value = from;
    return animateBack(0, curve: curve);
  }
}

class _OverlayRoute<T> extends RawDialogRoute<T> {
  _OverlayRoute({
    required this.menu,
    required super.barrierLabel,
    required this.barrierColorFor,
    required super.transitionDuration,
    required this.reverseTransitionDuration,
    required super.pageBuilder,
  });

  final bool menu;
  final Color Function(RwTokens) barrierColorFor;

  // Navigator invalidates the barrier when its inherited theme changes.
  @override
  Color get barrierColor => barrierColorFor(navigator!.context.rw);

  bool _wasReduced = false;

  @override
  final Duration reverseTransitionDuration;

  @override
  Curve get barrierCurve => Curves.linear;

  @override
  AnimationController createAnimationController() => _OverlayController(
    vsync: navigator!,
    duration: transitionDuration,
    reverseDuration: reverseTransitionDuration,
    curve: menu ? RwTokens.quickCurve : RwTokens.panelCurve,
  );

  @override
  Widget buildTransitions(
    BuildContext context,
    Animation<double> animation,
    Animation<double> secondaryAnimation,
    Widget child,
  ) => ExcludeSemantics(
    excluding: !animation.isForwardOrCompleted,
    child: child,
  );

  @override
  Widget buildModalBarrier() => Builder(
    builder: (context) {
      final still = _reduceMotion(context);
      final driver = controller!;
      if (!still) {
        // Keep the caller's timing if it came from a more local theme.
        if (_wasReduced) {
          final t = context.rw;
          driver.reverseDuration = menu ? t.exit : t.panelExit;
          _wasReduced = false;
        }
        return super.buildModalBarrier();
      }
      _wasReduced = true;
      driver.reverseDuration = Duration.zero;
      if (driver.isAnimating) {
        // The page and barrier paint their endpoints now. Finalizing a
        // popped route mutates Navigator, which must wait until after build.
        WidgetsBinding.instance.addPostFrameCallback((_) {
          if (navigator != null && driver.isAnimating) {
            driver.value = driver.isForwardOrCompleted ? 1 : 0;
          }
        });
      }
      return ModalBarrier(
        color: animation!.isForwardOrCompleted
            ? barrierColor
            : Colors.transparent,
        dismissible: barrierDismissible,
        semanticsLabel: barrierLabel,
        barrierSemanticsDismissible: semanticsDismissible,
      );
    },
  );
}

/// Keep the layout and the focus/scroll subtree mounted throughout. Only the
/// surface paints at an offset, not the full-screen route or its hit targets.
class RwOverlaySurface extends StatelessWidget {
  const RwOverlaySurface({
    required this.progress,
    required this.child,
    this.menuAbove,
  });

  final Animation<double> progress;
  final Widget child;
  final bool? menuAbove;

  @override
  Widget build(BuildContext context) {
    final still = _reduceMotion(context);
    return AnimatedBuilder(
      animation: progress,
      child: RepaintBoundary(child: child),
      builder: (_, child) {
        final value = still
            ? (progress.isForwardOrCompleted ? 1.0 : 0.0)
            : progress.value;
        return Opacity(
          opacity: value,
          alwaysIncludeSemantics: true,
          child: menuAbove == null
              ? Transform.scale(
                  scale: 1 - (1 - RwTokens.panelScale) * (1 - value),
                  transformHitTests: false,
                  child: child,
                )
              : Transform.translate(
                  offset: Offset(
                    0,
                    (menuAbove! ? 1 : -1) * RwTokens.menuTravel * (1 - value),
                  ),
                  transformHitTests: false,
                  child: child,
                ),
        );
      },
    );
  }
}
