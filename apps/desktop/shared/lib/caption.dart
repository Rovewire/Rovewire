import 'dart:math' as math;
import 'package:flutter/widgets.dart';
import 'package:rovewire_ui/rovewire_ui.dart';
import 'window_channel.dart';

typedef WindowControls =
    ({double width, Widget child}) Function(
      WindowChannel window,
      WindowSnapshot state,
      double scale,
    );

class DesktopCaption extends StatefulWidget {
  const DesktopCaption({
    super.key,
    required this.window,
    required this.commands,
    required this.controls,
  });
  final WindowChannel window;
  final WorkbenchCommands commands;
  final WindowControls controls;
  @override
  State<DesktopCaption> createState() => _CaptionState();
}

class _CaptionState extends State<DesktopCaption> {
  WorkbenchCommands get c => widget.commands;
  final _gap = GlobalKey();
  BarLayout? _published;
  int _revision = 0;

  // Measure the transformed rectangle: OS scale belongs to the window,
  // application zoom belongs to the widget tree and must be applied once.
  void _measure(WindowSnapshot state, bool candidate, RwTokens theme) {
    final dark = theme.dark;
    final background = theme.l1.toARGB32() & 0xffffff;
    final rev = ++_revision;
    WidgetsBinding.instance.addPostFrameCallback((_) async {
      if (!mounted || rev != _revision || state.phase == 'stopping') return;
      final box = _gap.currentContext?.findRenderObject() as RenderBox?;
      final bar = context.findRenderObject() as RenderBox?;
      if (box == null || bar == null || !box.hasSize || !bar.hasSize) return;
      final safe = state.safe;
      Rect? drag;
      final height = bar.localToGlobal(Offset(0, bar.size.height)).dy;
      if (candidate && safe != null) {
        final a = box.localToGlobal(Offset.zero);
        final b = box.localToGlobal(box.size.bottomRight(Offset.zero));
        final space = Rect.fromLTRB(
          math.max(safe.left, a.dx),
          math.max(safe.top, a.dy),
          math.min(safe.right, b.dx),
          math.min(height, b.dy),
        );
        if (space.width >= 64 && space.height >= 12) drag = space;
      }
      final next = (
        geometry: state.geometry,
        height: height,
        drag: drag,
        dark: dark,
        background: background,
      );
      if (_published == next) return;
      _published = next;
      try {
        await widget.window.setBar(next);
      } on WindowFailure catch (error) {
        if (!mounted || _published != next) return;
        _published = null;
        if (error.code == 'stale') {
          try {
            await widget.window.refresh();
          } on WindowFailure {
            return;
          }
        } else if (drag != null && state.overlay) {
          try {
            await widget.window.setBar((
              geometry: state.geometry,
              height: 0.0,
              drag: null,
              dark: dark,
              background: background,
            ));
          } on WindowFailure {
            return;
          }
        }
      }
    });
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return ValueListenableBuilder(
      valueListenable: widget.window,
      builder: (context, state, _) => LayoutBuilder(
        builder: (context, box) {
          if (state == null) return const SizedBox.shrink();
          final safe = state.safe;
          final zoom = c.scale;
          final unit = MediaQuery.textScalerOf(context).scale(13);
          final controls = widget.controls(widget.window, state, zoom);
          final minimum = 64 / zoom + 1;
          final width = box.maxWidth;
          final overlay =
              safe != null &&
              math.min(safe.right / zoom, width) >=
                  controls.width + 76 + minimum;
          // Keep the native controls until the host has accepted this layout.
          // During resizes the same strip stays pinned to the trailing edge.
          final reserve =
              (overlay || state.overlay) && width >= controls.width + 76;
          final available = width - (reserve ? controls.width : 0);
          final history = available >= 140 + minimum;
          final height = math.max(
            math.max(40.0, unit + 18),
            overlay ? safe.height / zoom : 0.0,
          );
          _measure(state, overlay, t);
          return ColoredBox(
            key: const ValueKey('caption-background'),
            color: t.l1,
            child: SizedBox(
              height: height,
              child: Row(
                children: [
                  const SizedBox(width: 8),
                  if (!c.sidebarToolsVisible)
                    TapRegion(
                      groupId: c.panelGroup,
                      child: RwIconButton(
                        icon: LucideIcons.panelLeft,
                        tooltip: c.sidebarOpen ? '收起左侧栏' : '展开左侧栏',
                        onPressed: c.toggleSidebar,
                      ),
                    ),
                  if (history) ...[
                    RwIconButton(
                      icon: LucideIcons.chevronLeft,
                      tooltip: '后退',
                      onPressed: c.back,
                    ),
                    RwIconButton(
                      icon: LucideIcons.chevronRight,
                      tooltip: '前进',
                      onPressed: c.forward,
                    ),
                  ],
                  if (!c.sidebarToolsVisible)
                    RwIconButton(
                      key: const ValueKey('caption-search'),
                      icon: LucideIcons.search,
                      tooltip: '搜索 · Ctrl+K',
                      onPressed: c.search,
                    ),
                  const SizedBox(width: 4),
                  Expanded(child: SizedBox.expand(key: _gap)),
                  if (reserve)
                    SizedBox(
                      width: controls.width,
                      height: height,
                      child: state.overlay ? controls.child : null,
                    ),
                ],
              ),
            ),
          );
        },
      ),
    );
  }
}
