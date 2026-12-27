import 'dart:math' as math;
import '../design/components.dart';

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
  });

  final bool shown, enter, compact;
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
    } else if (widget.shown != old.shown) {
      _move();
    }
  }

  bool get _reduced =>
      context.rw.reducedMotion || MediaQuery.disableAnimationsOf(context);

  void _move() {
    final distance = (_target - _position.value).abs();
    if (_reduced || distance == 0) {
      _position.value = _target;
      return;
    }
    _position.animateTo(
      _target,
      curve: RwTokens.panelCurve,
      duration: context.rw.panel * math.sqrt(distance),
    );
  }

  @override
  void dispose() {
    _position.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => ClipRect(
    child: AnimatedBuilder(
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
        final left = 1 - _position.value;
        return Offstage(
          offstage: !widget.shown && _position.value == 0,
          child: widget.enter
              ? Transform.translate(offset: Offset(16 * left, 0), child: child)
              : FractionalTranslation(
                  translation: Offset(-left, 0),
                  child: child,
                ),
        );
      },
    ),
  );
}
