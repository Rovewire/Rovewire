import 'dart:math' as math;

import 'appearance_data.dart';
import 'components.dart';

/// The parent chooses between a stretched row and an inline control. Both
/// layouts use the same three hit areas and one sliding selection.
class ColorModeControl extends StatelessWidget {
  const ColorModeControl({
    super.key,
    required this.mode,
    required this.onChanged,
    this.quick = false,
  });

  final String mode;
  final ValueChanged<String>? onChanged;
  final bool quick;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final font = quick ? t.captionSize + 1 : t.uiSize - 1;
    final scaled = MediaQuery.textScalerOf(context).scale(font);
    final index = colorModes.keys.toList().indexOf(mode);
    return Semantics(
      container: true,
      label: '颜色模式',
      child: LayoutBuilder(
        builder: (context, constraints) {
          final width = quick && constraints.hasBoundedWidth
              ? constraints.maxWidth
              : constraints.constrainWidth((scaled * 4 + 39) * 3 + 8);
          final slot = (width - (quick ? 0 : 8)) / colorModes.length;
          final showIcons = slot >= scaled * 4 + 30;
          final short = slot < scaled * 4 + 5;
          return Container(
            width: width,
            padding: quick ? null : const EdgeInsets.all(3),
            decoration: quick
                ? null
                : BoxDecoration(
                    color: t.l1,
                    borderRadius: BorderRadius.circular(12),
                    border: Border.all(color: t.border),
                  ),
            child: Stack(
              children: [
                if (index >= 0)
                  Positioned.fill(
                    child: AnimatedAlign(
                      duration: MediaQuery.disableAnimationsOf(context)
                          ? Duration.zero
                          : t.panel,
                      curve: RwTokens.pushCurve,
                      alignment: AlignmentDirectional(index - 1.0, 0),
                      child: FractionallySizedBox(
                        widthFactor: 1 / colorModes.length,
                        heightFactor: 1,
                        child: DecoratedBox(
                          key: const ValueKey('color-mode-indicator'),
                          decoration: BoxDecoration(
                            color: t.active,
                            borderRadius: BorderRadius.circular(8),
                          ),
                        ),
                      ),
                    ),
                  ),
                Row(
                  children: [
                    for (final entry in colorModes.entries)
                      Expanded(
                        child: Tooltip(
                          message: entry.value,
                          excludeFromSemantics: true,
                          child: RwAction(
                            foreground: entry.key == mode
                                ? t.text
                                : t.secondary,
                            selected: entry.key == mode,
                            ripple: false,
                            background: Colors.transparent,
                            onPressed: onChanged == null
                                ? null
                                : () {
                                    if (entry.key != mode || quick)
                                      onChanged!(entry.key);
                                  },
                            child: Container(
                              alignment: Alignment.center,
                              constraints: BoxConstraints(
                                minHeight: math.max(
                                  quick ? t.menuRow : 36.0,
                                  scaled * 1.45 + 10,
                                ),
                              ),
                              child: Row(
                                mainAxisSize: MainAxisSize.min,
                                children: [
                                  if (showIcons) ...[
                                    Icon(switch (entry.key) {
                                      'system' => LucideIcons.monitor,
                                      'light' => LucideIcons.sun,
                                      _ => LucideIcons.moon,
                                    }, size: 15),
                                    const SizedBox(width: 6),
                                  ],
                                  Flexible(
                                    child: Text(
                                      short && entry.key == 'system'
                                          ? '系统'
                                          : entry.value,
                                      semanticsLabel: entry.value,
                                      textAlign: TextAlign.center,
                                      style: TextStyle(
                                        fontSize: font,
                                        fontWeight: entry.key == mode
                                            ? FontWeight.w500
                                            : FontWeight.w400,
                                      ),
                                    ),
                                  ),
                                ],
                              ),
                            ),
                          ),
                        ),
                      ),
                  ],
                ),
              ],
            ),
          );
        },
      ),
    );
  }
}
