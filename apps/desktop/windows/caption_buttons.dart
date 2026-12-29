import 'dart:math' as math;

import 'package:flutter/widgets.dart';
import 'package:rovewire_ui/rovewire_ui.dart';

import '../shared/lib/window_channel.dart';

/// The measured strip is the only source of Windows caption hit rectangles.
/// Keep usable targets at reduced zoom and reserve drag space at high zoom.
({double width, Widget child}) windowsControls(
  WindowChannel window,
  WindowSnapshot state,
  double scale,
) => (
  width: 3 * (46 * scale).clamp(40.0, 56.0) / scale,
  child: RepaintBoundary(
    child: ValueListenableBuilder(
      valueListenable: window.caption,
      builder: (context, feedback, _) {
        final t = context.rw;
        final density = MediaQuery.devicePixelRatioOf(context) * scale;
        Widget button(String action, String label) {
          final close = action == 'close';
          final hovered = feedback.hover == action;
          final down = feedback.pressed == action;
          final fill = !hovered
              ? const Color(0x00000000)
              : close
              ? Color(down ? 0xffa42019 : 0xffc42b1c)
              : t.text.withValues(alpha: down ? .15 : .085);
          return Expanded(
            child: Semantics(
              label: label,
              button: true,
              child: RwAction(
                key: ValueKey('caption-$action'),
                radius: 0,
                ripple: false,
                scale: false,
                onPressed: () => window.captionAction(action),
                child: AnimatedContainer(
                  duration: t.reducedMotion ? Duration.zero : t.press,
                  color: fill,
                  child: CustomPaint(
                    painter: _Glyph(
                      action,
                      state.maximized,
                      density,
                      close && hovered ? const Color(0xffffffff) : t.text,
                    ),
                    child: const SizedBox.expand(),
                  ),
                ),
              ),
            ),
          );
        }

        return Row(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            button('minimize', '最小化'),
            button('maximize', state.maximized ? '还原' : '最大化'),
            button('close', '关闭'),
          ],
        );
      },
    ),
  ),
);

/// Pixel-aligned outlines use the current title foreground, including presets.
class _Glyph extends CustomPainter {
  const _Glyph(this.action, this.maximized, this.density, this.color);
  final String action;
  final bool maximized;
  final double density;
  final Color color;

  @override
  void paint(Canvas canvas, Size size) {
    final thickness = math.max(1, density.round());
    final span = (10 * density).round() - thickness;
    final origin = Offset(
      ((size.width * density - span - thickness) / 2).round() + thickness / 2,
      ((size.height * density - span - thickness) / 2).round() + thickness / 2,
    );
    canvas.scale(1 / density);
    canvas.translate(origin.dx, origin.dy);
    final p = Paint()
      ..color = color
      ..strokeWidth = thickness.toDouble()
      ..style = PaintingStyle.stroke
      ..strokeCap = StrokeCap.square;
    final d = span.toDouble();
    switch (action) {
      case 'minimize':
        final y = (d / 2).roundToDouble();
        canvas.drawLine(Offset(0, y), Offset(d, y), p);
      case 'maximize':
        if (!maximized) {
          canvas.drawRect(Rect.fromLTWH(0, 0, d, d), p);
        } else {
          final inset = (2 * density).roundToDouble();
          canvas.drawPath(
            Path()
              ..moveTo(inset, inset)
              ..lineTo(inset, 0)
              ..lineTo(d, 0)
              ..lineTo(d, d - inset)
              ..lineTo(d - inset, d - inset),
            p,
          );
          canvas.drawRect(Rect.fromLTRB(0, inset, d - inset, d), p);
        }
      case 'close':
        canvas.drawLine(Offset.zero, Offset(d, d), p);
        canvas.drawLine(Offset(0, d), Offset(d, 0), p);
    }
  }

  @override
  bool shouldRepaint(_Glyph old) =>
      old.action != action ||
      old.maximized != maximized ||
      old.density != density ||
      old.color != color;
}
