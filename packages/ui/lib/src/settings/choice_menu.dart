import 'dart:math' as math;
import 'package:flutter/services.dart' show LogicalKeyboardKey;

import '../design/components.dart';
import 'motion.dart';

/// Keep the SDK's dismissal, outside-tap and scroll handling. Its optional
/// Material menu animation changes layout height, so paint our own surface.
class ChoiceMenu extends StatefulWidget {
  const ChoiceMenu({super.key, required this.anchor, required this.options});
  final Widget Function(bool open, VoidCallback toggle, FocusNode focus) anchor;
  final Widget Function(VoidCallback close, FocusNode selected) options;
  @override
  State<ChoiceMenu> createState() => _ChoiceMenuState();
}

class _ChoiceMenuState extends State<ChoiceMenu>
    with SingleTickerProviderStateMixin {
  final _menu = MenuController();
  final _trigger = FocusNode(), _selected = FocusNode();
  late final _progress = AnimationController(vsync: this);
  VoidCallback? _hide;
  bool _open = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    final t = context.rw;
    _progress.duration = t.fast;
    _progress.reverseDuration = t.exit;
    if (!motionDisabled(context)) return;
    _progress.value = _open ? 1 : 0;
    if (_hide != null) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted) _finish();
      });
    }
  }

  @override
  void dispose() {
    _trigger.dispose();
    _selected.dispose();
    _progress.dispose();
    super.dispose();
  }

  void _show(Offset? position, VoidCallback show) {
    if (_open) return;
    if (!_menu.isOpen) show();
    _hide = null;
    setState(() => _open = true);
    // A reversal reuses the existing overlay. Autofocus alone would only
    // run on its first mount, leaving Escape and arrow keys on the anchor.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && _open && _selected.context != null)
        _selected.requestFocus();
    });
    if (motionDisabled(context)) {
      _progress.value = 1;
    } else {
      _progress.forward();
    }
  }

  void _close(VoidCallback hide) {
    if (!_open) return;
    setState(() => _open = false);
    _hide = hide;
    if (motionDisabled(context)) {
      _progress.value = 0;
      _finish();
    } else {
      // forward() cancels this completion if the anchor is tapped again.
      _progress.reverse().whenComplete(_finish);
    }
  }

  void _dismiss() {
    _menu.close();
    _trigger.requestFocus();
  }

  void _finish() {
    final hide = _hide;
    _hide = null;
    hide?.call();
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return RawMenuAnchor(
      controller: _menu,
      childFocusNode: _trigger,
      onOpenRequested: _show,
      onCloseRequested: _close,
      builder: (_, controller, _) => widget.anchor(
        _open,
        () => _open ? controller.close() : controller.open(),
        _trigger,
      ),
      overlayBuilder: (ctx, info) => CustomSingleChildLayout(
        delegate: _Position(
          info.anchorRect,
          MediaQuery.viewInsetsOf(ctx) + MediaQuery.paddingOf(ctx),
        ),
        child: IgnorePointer(
          ignoring: !_open,
          child: ExcludeFocus(
            excluding: !_open,
            child: TapRegion(
              groupId: info.tapRegionGroupId,
              child: CallbackShortcuts(
                bindings: {
                  const SingleActivator(LogicalKeyboardKey.escape): _dismiss,
                },
                child: FocusScope(
                  autofocus: true,
                  child: SettingsTransition(
                    progress: _progress,
                    child: Material(
                      animationDuration: Duration.zero,
                      color: t.l3,
                      clipBehavior: Clip.antiAlias,
                      shape: RoundedRectangleBorder(
                        borderRadius: BorderRadius.circular(12),
                        side: BorderSide(color: t.border2),
                      ),
                      child: RwScrollView(
                        padding: const EdgeInsets.all(5),
                        child: IntrinsicWidth(
                          child: widget.options(_dismiss, _selected),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

class _Position extends SingleChildLayoutDelegate {
  const _Position(this.anchor, this.insets);
  final Rect anchor;
  final EdgeInsets insets;

  double _below(Size size) => size.height - insets.bottom - anchor.bottom - 12;
  double get _above => anchor.top - insets.top - 12;

  @override
  BoxConstraints getConstraintsForChild(BoxConstraints constraints) {
    final size = constraints.biggest;
    final width = (size.width - insets.horizontal - 16).clamp(0.0, 360.0);
    return BoxConstraints(
      minWidth: math.min(width, anchor.width),
      maxWidth: width,
      maxHeight: math.max(0, math.max(_above, _below(size))),
    );
  }

  @override
  Offset getPositionForChild(Size size, Size childSize) {
    final right = size.width - insets.right - 8 - childSize.width;
    final x = math.max(insets.left + 8, math.min(anchor.left, right));
    final y = _below(size) >= childSize.height
        ? anchor.bottom + 4
        : anchor.top - 4 - childSize.height;
    return Offset(x, y);
  }

  @override
  bool shouldRelayout(_Position old) =>
      old.anchor != anchor || old.insets != insets;
}
