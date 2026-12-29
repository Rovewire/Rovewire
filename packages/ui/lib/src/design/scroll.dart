import 'dart:math' as math;

import 'package:flutter/rendering.dart' show ScrollDirection;
import 'package:flutter/scheduler.dart' show Ticker;
import 'package:flutter/widgets.dart';

import 'material.dart' show ScrollbarThemeData;
import 'tokens.dart';

/// Every surface shares a fading, overlay-only thumb. The hover and drag
/// widths change the painted thumb, never the content's constraints.
ScrollbarThemeData rwScrollbarTheme(RwTokens tokens) {
  final high = tokens.highContrast;
  return ScrollbarThemeData(
    trackVisibility: const WidgetStatePropertyAll(false),
    thumbVisibility: const WidgetStatePropertyAll(false),
    crossAxisMargin: 2,
    mainAxisMargin: 3,
    minThumbLength: 26,
    radius: const Radius.circular(8),
    thickness: WidgetStateProperty.resolveWith((states) {
      if (states.contains(WidgetState.dragged)) return 6;
      if (states.contains(WidgetState.hovered)) return 5;
      return high ? 4 : 3;
    }),
    thumbColor: WidgetStateProperty.resolveWith((states) {
      final alpha = states.contains(WidgetState.dragged)
          ? .68
          : states.contains(WidgetState.hovered)
          ? .46
          : .24;
      return tokens.text.withValues(alpha: high ? math.max(.62, alpha) : alpha);
    }),
  );
}

/// Handle wheel input after Flutter has selected the nested scrollable, axis
/// and direction. Touch drags, page keys and programmatic jumps stay native.
class RwScrollController extends ScrollController {
  RwScrollController({
    super.initialScrollOffset,
    super.keepScrollOffset,
    super.debugLabel,
  });

  @override
  ScrollPosition createScrollPosition(
    ScrollPhysics physics,
    ScrollContext context,
    ScrollPosition? oldPosition,
  ) => _WheelPosition(
    physics: physics,
    context: context,
    initialPixels: initialScrollOffset,
    keepScrollOffset: keepScrollOffset,
    oldPosition: oldPosition,
    debugLabel: debugLabel,
  );
}

class _WheelPosition extends ScrollPositionWithSingleContext {
  _WheelPosition({
    required super.physics,
    required super.context,
    required super.initialPixels,
    required super.keepScrollOffset,
    super.oldPosition,
    super.debugLabel,
  });

  Duration get _duration {
    final area = context.storageContext;
    if (area
            .getInheritedWidgetOfExactType<MediaQuery>()
            ?.data
            .disableAnimations ==
        true) {
      return Duration.zero;
    }
    return area.getInheritedWidgetOfExactType<RwTheme>()?.tokens.fast ??
        const Duration(milliseconds: 145);
  }

  double _bounded(double value) =>
      value.clamp(minScrollExtent, maxScrollExtent);

  @override
  void pointerScroll(double delta) {
    if (!delta.isFinite) return;
    final current = activity;
    // Small high-resolution steps already describe continuous movement.
    if (delta == 0 || (delta.abs() < 16 && current is! _WheelActivity)) {
      return super.pointerScroll(delta);
    }
    final duration = _duration;
    if (duration == Duration.zero || outOfRange) {
      return super.pointerScroll(delta);
    }
    if (current is _WheelActivity) {
      current.add(delta, duration);
    } else {
      if (_bounded(pixels + delta) == pixels) return;
      beginActivity(_WheelActivity(this, delta, duration));
    }
    updateUserScrollDirection(
      delta > 0 ? ScrollDirection.reverse : ScrollDirection.forward,
    );
  }
}

/// One ticker per wheel burst. A new impulse extends the remaining distance
/// without restarting the clock. Reversing discards untravelled distance.
class _WheelActivity extends ScrollActivity {
  _WheelActivity(_WheelPosition position, double delta, Duration duration)
    : _target = position.pixels,
      super(position) {
    add(delta, duration);
    _ticker = position.context.vsync.createTicker(_tick)..start();
  }

  late final Ticker _ticker;
  double _target;
  Duration _last = Duration.zero;
  late Duration _remaining;

  _WheelPosition get _position => delegate as _WheelPosition;

  @override
  bool get isScrolling => true;
  @override
  bool get shouldIgnorePointer => false;
  @override
  double velocity = 0;

  void add(double delta, Duration duration) {
    final p = _position;
    if ((_target - p.pixels) * delta < 0) _target = p.pixels;
    _target = p._bounded(_target + delta);
    _remaining = duration;
  }

  void _tick(Duration elapsed) {
    final step = elapsed - _last;
    _last = elapsed;
    if (step <= Duration.zero) return;
    final p = _position;
    _target = p._bounded(_target);
    final remaining = _remaining.inMicroseconds;
    _remaining -= step;
    final finish = _remaining <= Duration.zero || p._duration == Duration.zero;
    // Integrate an ease-out curve over time, independent of refresh rate.
    final r = finish ? 0.0 : _remaining.inMicroseconds / remaining;
    final next = _target + (p.pixels - _target) * r * r * r;
    velocity =
        (next - p.pixels) *
        Duration.microsecondsPerSecond /
        step.inMicroseconds;
    final overflow = p.setPixels(next);
    if (_ticker.isActive && (finish || overflow != 0 || p.pixels == _target)) {
      p.goBallistic(0);
    }
  }

  @override
  void dispose() {
    _ticker.dispose();
    super.dispose();
  }
}

/// Give each list, text editor or popup its own lifetime and scroll position.
class RwScrollArea extends StatefulWidget {
  const RwScrollArea({super.key, required this.builder});

  final Widget Function(ScrollController controller) builder;

  @override
  State<RwScrollArea> createState() => _RwScrollAreaState();
}

class _RwScrollAreaState extends State<RwScrollArea> {
  final _controller = RwScrollController();

  @override
  Widget build(BuildContext context) => widget.builder(_controller);

  @override
  void dispose() {
    _controller.dispose();
    super.dispose();
  }
}

class RwScrollView extends RwScrollArea {
  RwScrollView({
    super.key,
    Axis scrollDirection = Axis.vertical,
    bool reverse = false,
    EdgeInsetsGeometry? padding,
    required Widget child,
  }) : super(
         builder: (controller) => SingleChildScrollView(
           controller: controller,
           primary: false,
           scrollDirection: scrollDirection,
           reverse: reverse,
           padding: padding,
           child: child,
         ),
       );
}
