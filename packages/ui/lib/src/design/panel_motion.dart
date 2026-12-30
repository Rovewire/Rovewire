import 'dart:math' as math;
import 'package:flutter/widgets.dart';
import 'tokens.dart';

/// Round just the junction where a persistent sidebar meets the caption.
/// The clip stays mounted when collapsing the sidebar to preserve editor state.
class RwPaneSurface extends StatelessWidget {
  const RwPaneSurface({super.key, required this.joined, required this.child});

  final bool joined;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return ColoredBox(
      color: t.l1,
      child: ClipRRect(
        clipBehavior: joined ? Clip.antiAlias : Clip.none,
        borderRadius: joined
            ? const BorderRadius.only(topLeft: Radius.circular(RwTokens.small))
            : BorderRadius.zero,
        child: ColoredBox(color: t.l0, child: child),
      ),
    );
  }
}

/// Keep only the outgoing identity until the reverse animation completes.
/// Rebuild it from current data so that revoked resources never get frozen
/// into a departing surface. Use a new key when the owning instance changes.
class RwPanelSlot<T extends Object> extends StatefulWidget {
  const RwPanelSlot({
    super.key,
    required this.value,
    required this.builder,
    this.vertical = false,
  });

  final T? value;
  final Widget Function(T value, bool shown) builder;
  final bool vertical;

  @override
  State<RwPanelSlot<T>> createState() => _RwPanelSlotState<T>();
}

class _RwPanelSlotState<T extends Object> extends State<RwPanelSlot<T>> {
  late T? _current = widget.value;

  @override
  void didUpdateWidget(RwPanelSlot<T> old) {
    super.didUpdateWidget(old);
    _current = widget.value ?? _current;
  }

  void _release() {
    if (mounted && widget.value == null && _current != null) {
      setState(() => _current = null);
    }
  }

  @override
  Widget build(BuildContext context) {
    final current = _current;
    if (current == null) return const SizedBox.shrink();
    final shown = widget.value != null;
    return SidePanel(
      enter: true,
      vertical: widget.vertical,
      shown: shown,
      onHidden: _release,
      child: widget.builder(current, shown),
    );
  }
}

/// A fixed-size slot. The adjacent pane lays out once at its new width.
/// Reversing a gesture starts at the current paint position. A departing
/// sidebar loses focus, input and semantics immediately, before it slides away.
class SidePanel extends StatefulWidget {
  const SidePanel({
    super.key,
    required this.shown,
    required this.child,
    this.enter = false,
    this.compact = false,
    this.layout,
    this.onHidden,
    this.vertical = false,
  });

  /// Use this when adjacent surfaces must share the exact same clock, including
  /// reversals and reduced motion. The child subtree stays out of the tick.
  final Widget Function(double progress, Widget panel)? layout;
  final bool shown, enter, compact;
  final bool vertical;
  final VoidCallback? onHidden;
  final Widget child;

  @override
  State<SidePanel> createState() => _SidePanelState();
}

class _SidePanelState extends State<SidePanel>
    with SingleTickerProviderStateMixin {
  late final _position = AnimationController(
    vsync: this,
    value: widget.shown && !widget.enter ? 1 : 0,
  );
  double get _target => widget.shown ? 1 : 0;
  bool _initial = true;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    if (_initial || _reduced) _move();
    _initial = false;
  }

  @override
  void didUpdateWidget(SidePanel old) {
    super.didUpdateWidget(old);
    if (widget.compact != old.compact) {
      _position.value = _target;
      _notifyHidden();
    } else if (widget.shown != old.shown) {
      _move();
    }
  }

  bool get _reduced =>
      context.rw.reducedMotion || MediaQuery.disableAnimationsOf(context);

  void _notifyHidden() {
    if (widget.shown || widget.onHidden == null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && !widget.shown && _position.value == 0) {
        widget.onHidden?.call();
      }
    });
    WidgetsBinding.instance.ensureVisualUpdate();
  }

  void _move() {
    final distance = (_target - _position.value).abs();
    if (_reduced || distance == 0) {
      _position.value = _target;
      _notifyHidden();
      return;
    }
    final t = context.rw;
    _position
        .animateTo(
          _target,
          curve: widget.shown ? RwTokens.pushCurve : RwTokens.popCurve,
          duration:
              (widget.shown ? t.panel : t.panelExit) * math.sqrt(distance),
        )
        .then<void>((_) {
          if (mounted) _notifyHidden();
        });
  }

  @override
  void dispose() {
    _position.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => AnimatedBuilder(
    animation: _position,
    child: IgnorePointer(
      ignoring: !widget.shown,
      child: ExcludeFocus(
        excluding: !widget.shown,
        child: ExcludeSemantics(
          excluding: !widget.shown,
          child: TickerMode(
            enabled: widget.shown,
            child: RepaintBoundary(child: widget.child),
          ),
        ),
      ),
    ),
    builder: (_, child) {
      final remaining = 1 - _position.value;
      final panel = ClipRect(
        clipBehavior: widget.vertical ? Clip.none : Clip.hardEdge,
        child: Offstage(
          offstage: !widget.shown && _position.value == 0,
          child: Transform.translate(
            offset: widget.vertical
                ? Offset(0, -7 * remaining)
                : Offset((widget.enter ? 12 : -12) * remaining, 0),
            child: Opacity(opacity: _position.value, child: child),
          ),
        ),
      );
      return widget.layout?.call(_position.value, panel) ?? panel;
    },
  );
}
