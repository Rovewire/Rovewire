import 'dart:math' as math;
import 'components.dart';

part 'motion.dart';

Future<T?> showSheet<T>(
  BuildContext context, {
  required String title,
  required WidgetBuilder builder,
  double width = 440,
}) {
  return showRwOverlay<T>(
    context: context,
    barrierLabel: '关闭$title',
    barrierColor: (t) => Colors.black.withValues(alpha: t.dark ? .54 : .24),
    pageBuilder: (ctx, progress, _) => SafeArea(
      child: Padding(
        padding: EdgeInsets.fromLTRB(
          16,
          20,
          16,
          20 + MediaQuery.viewInsetsOf(ctx).bottom,
        ),
        child: Center(
          child: RwOverlaySurface(
            progress: progress,
            child: ConstrainedBox(
              constraints: BoxConstraints(maxWidth: width),
              child: Builder(
                builder: (ctx) {
                  final theme = ctx.rw;
                  return DecoratedBox(
                    decoration: BoxDecoration(
                      color: theme.l1,
                      borderRadius: BorderRadius.circular(16),
                      border: Border.all(color: theme.border2),
                      boxShadow: [
                        BoxShadow(
                          color: Colors.black.withValues(alpha: .16),
                          blurRadius: 34,
                          offset: const Offset(0, 9),
                        ),
                      ],
                    ),
                    child: Material(
                      animationDuration: Duration.zero,
                      type: MaterialType.transparency,
                      child: Column(
                        mainAxisSize: MainAxisSize.min,
                        children: [
                          Padding(
                            padding: const EdgeInsets.fromLTRB(20, 12, 12, 8),
                            child: Row(
                              children: [
                                Expanded(
                                  child: Text(
                                    title,
                                    maxLines: 1,
                                    overflow: TextOverflow.ellipsis,
                                    style: TextStyle(
                                      fontSize: theme.bodySize + 1,
                                      fontWeight: FontWeight.w600,
                                    ),
                                  ),
                                ),
                                RwIconButton(
                                  icon: LucideIcons.x,
                                  tooltip: '关闭',
                                  onPressed: () => Navigator.of(ctx).pop(),
                                ),
                              ],
                            ),
                          ),
                          Flexible(
                            child: Padding(
                              padding: const EdgeInsets.fromLTRB(20, 4, 20, 20),
                              child: RwScrollView(child: builder(ctx)),
                            ),
                          ),
                        ],
                      ),
                    ),
                  );
                },
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

Future<bool> ask(
  BuildContext context, {
  required String title,
  required String message,
  String accept = '确认',
  bool danger = false,
}) async {
  return await showSheet<bool>(
        context,
        title: title,
        builder: (ctx) => Column(
          crossAxisAlignment: CrossAxisAlignment.stretch,
          mainAxisSize: MainAxisSize.min,
          children: [
            SelectableText(
              message,
              style: TextStyle(
                color: ctx.rw.secondary,
                fontSize: ctx.rw.uiSize,
                height: 1.6,
              ),
            ),
            const SizedBox(height: 20),
            Wrap(
              alignment: WrapAlignment.end,
              spacing: 8,
              runSpacing: 8,
              children: [
                RwButton(
                  label: '取消',
                  autofocus: true,
                  onPressed: () => Navigator.of(ctx).pop(false),
                ),
                RwButton(
                  label: accept,
                  primary: true,
                  danger: danger,
                  onPressed: () => Navigator.of(ctx).pop(true),
                ),
              ],
            ),
          ],
        ),
      ) ??
      false;
}

typedef MenuChoice = ({
  Widget? leading,
  String label,
  VoidCallback? action,
  bool selected,
});
MenuChoice choice(
  String label,
  VoidCallback? action, {
  IconData? icon,
  Widget? leading,
  bool selected = false,
}) => (
  label: label,
  action: action,
  leading: leading ?? (icon != null ? Icon(icon, size: 15) : null),
  selected: selected,
);

class AnchorMenu extends StatelessWidget {
  const AnchorMenu({
    super.key,
    required this.label,
    required this.child,
    required this.choices,
    this.width = 210,
    this.alignRight = false,
    this.enabled = true,
  });
  final String label;
  final Widget child;
  final List<MenuChoice> Function() choices;
  final double width;
  final bool alignRight, enabled;

  Future<void> _show(BuildContext context) async {
    final entries = choices();
    if (entries.isEmpty) return;
    final firstEnabled = entries.indexWhere((v) => v.action != null);
    final box = context.findRenderObject()! as RenderBox;
    final overlay = Navigator.of(context, rootNavigator: true).overlay!;
    final frame = overlay.context.findRenderObject()! as RenderBox;
    final rect = box.localToGlobal(Offset.zero, ancestor: frame) & box.size;
    final select = await showRwOverlay<int>(
      context: context,
      barrierColor: (_) => Colors.transparent,
      barrierLabel: '关闭$label',
      menu: true,
      pageBuilder: (ctx, progress, _) => LayoutBuilder(
        builder: (ctx, max) {
          final t = ctx.rw;
          final w = math.min(width, math.max(1.0, max.maxWidth - 16));
          final left = (alignRight ? rect.right - w : rect.left)
              .clamp(8.0, math.max(8.0, max.maxWidth - w - 8))
              .toDouble();
          final below =
              max.maxHeight -
              rect.bottom -
              14 -
              MediaQuery.viewInsetsOf(ctx).bottom;
          final up =
              below < math.min(270, entries.length * t.menuRow + 16) &&
              rect.top > below;
          final h = math.max(32.0, up ? rect.top - 14 : below);
          return Stack(
            children: [
              Positioned(
                left: left,
                width: w,
                top: up ? null : rect.bottom + 5,
                bottom: up ? max.maxHeight - rect.top + 5 : null,
                child: RwOverlaySurface(
                  progress: progress,
                  menuAbove: up,
                  child: ConstrainedBox(
                    constraints: BoxConstraints(maxHeight: h),
                    child: DecoratedBox(
                      decoration: BoxDecoration(
                        color: t.l0,
                        borderRadius: BorderRadius.circular(12),
                        border: Border.all(color: t.border2),
                        boxShadow: [
                          BoxShadow(
                            color: Colors.black.withValues(
                              alpha: t.dark ? .34 : .13,
                            ),
                            blurRadius: 25,
                            offset: const Offset(0, 6),
                          ),
                        ],
                      ),
                      child: Material(
                        animationDuration: Duration.zero,
                        type: MaterialType.transparency,
                        child: FocusTraversalGroup(
                          child: RwScrollArea(
                            builder: (wheel) => ListView.builder(
                              controller: wheel,
                              shrinkWrap: true,
                              padding: const EdgeInsets.all(6),
                              itemCount: entries.length,
                              itemBuilder: (ctx, i) {
                                final item = entries[i];
                                return RwAction(
                                  autofocus: i == firstEnabled,
                                  ripple: false,
                                  scale: false,
                                  selected: item.selected,
                                  onPressed: item.action == null
                                      ? null
                                      : () => Navigator.pop(ctx, i),
                                  child: Container(
                                    alignment: Alignment.centerLeft,
                                    constraints: BoxConstraints(
                                      minHeight: t.menuRow + 2,
                                    ),
                                    padding: const EdgeInsets.symmetric(
                                      horizontal: 11,
                                      vertical: 5,
                                    ),
                                    child: Row(
                                      children: [
                                        if (item.leading != null) ...[
                                          item.leading!,
                                          const SizedBox(width: 10),
                                        ],
                                        Expanded(
                                          child: Text(
                                            item.label,
                                            maxLines: 1,
                                            overflow: TextOverflow.ellipsis,
                                            style: TextStyle(
                                              fontSize: t.uiSize,
                                              height: 1.4,
                                            ),
                                          ),
                                        ),
                                        if (item.selected)
                                          const Icon(
                                            LucideIcons.check,
                                            size: 14,
                                          ),
                                      ],
                                    ),
                                  ),
                                );
                              },
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ],
          );
        },
      ),
    );
    if (select != null && context.mounted) {
      // Complete the navigator's focus handoff before an action can open
      // another surface and record where keyboard focus should return.
      FocusManager.instance.applyFocusChangesIfNeeded();
      if (context.mounted) entries[select].action?.call();
    }
  }

  @override
  Widget build(BuildContext context) => Semantics(
    label: label,
    child: RwAction(
      onPressed: enabled ? () => _show(context) : null,
      scale: false,
      ripple: false,
      child: child,
    ),
  );
}
