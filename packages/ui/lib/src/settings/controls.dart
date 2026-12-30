import 'dart:math' as math;

import '../design/components.dart';
import 'choice_menu.dart';
import 'motion.dart';

TextStyle settingsText(
  BuildContext context, {
  Color? color,
  double? size,
  FontWeight? weight,
}) {
  final t = context.rw;
  return TextStyle(
    fontFamily: t.font,
    fontFamilyFallback: RwTokens.fallback,
    color: color ?? t.text,
    fontSize: size ?? t.uiSize,
    fontWeight: weight ?? FontWeight.w400,
    height: 1.5,
    decoration: TextDecoration.none,
    letterSpacing: 0,
  );
}

class Detail extends StatelessWidget {
  const Detail(
    this.text, {
    super.key,
    this.error = false,
    this.success = false,
    this.live = false,
  });
  final String text;
  final bool error, success, live;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final color = error
        ? t.danger
        : success
        ? t.good
        : t.secondary;
    return Semantics(
      liveRegion: live,
      child: Text(
        text,
        style: settingsText(context, color: color, size: t.uiSize - 1),
      ),
    );
  }
}

class StatusLabel extends StatelessWidget {
  const StatusLabel(
    this.label, {
    super.key,
    this.good = false,
    this.error = false,
  });
  final String label;
  final bool good, error;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Row(
      mainAxisSize: MainAxisSize.min,
      children: [
        Container(
          height: 6,
          width: 6,
          decoration: BoxDecoration(
            shape: BoxShape.circle,
            color: good
                ? t.good
                : error
                ? t.danger
                : t.muted,
          ),
        ),
        const SizedBox(width: 6),
        Flexible(child: Detail(label)),
      ],
    );
  }
}

class QuietButton extends StatelessWidget {
  const QuietButton(
    this.label,
    this.onPressed, {
    super.key,
    this.icon,
    this.trailing,
    this.active = false,
    this.compact = true,
  });
  final String label;
  final VoidCallback? onPressed;
  final IconData? icon, trailing;
  final bool active, compact;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return RwAction(
      onPressed: onPressed,
      ripple: false,
      selected: active,
      foreground: active ? t.accentBright : null,
      child: Container(
        padding: EdgeInsets.symmetric(
          horizontal: compact ? 10 : 7,
          vertical: 5,
        ),
        constraints: BoxConstraints(
          minHeight: math.max(compact ? 32 : 36, t.menuRow),
        ),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            if (icon != null) ...[
              Icon(icon, size: compact ? 16 : 18),
              const SizedBox(width: 6),
            ],
            Flexible(
              child: Text(
                label,
                style: TextStyle(
                  fontSize: t.uiSize - (compact ? 1 : 0),
                  fontWeight: FontWeight.w500,
                ),
              ),
            ),
            if (trailing != null) ...[
              const SizedBox(width: 6),
              Icon(trailing, size: 15, color: t.secondary),
            ],
          ],
        ),
      ),
    );
  }
}

class Choice extends StatelessWidget {
  const Choice(
    this.label,
    this.options,
    this.value,
    this.onChanged, {
    super.key,
    this.width,
  });
  final String label;
  final Map<Object, String> options;
  final Object value;
  final ValueChanged<Object>? onChanged;
  final double? width;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final current = options[value] ?? options.values.first;
    return ChoiceMenu(
      options: (close, selected) => DefaultTextStyle(
        style: settingsText(context, size: t.uiSize - 1),
        child: Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            for (final e in options.entries)
              RwAction(
                selected: e.key == value,
                focusNode: e.key == value ? selected : null,
                onPressed: onChanged == null
                    ? null
                    : () {
                        close();
                        if (e.key != value) onChanged!(e.key);
                      },
                child: Padding(
                  padding: const EdgeInsets.symmetric(
                    vertical: 7,
                    horizontal: 10,
                  ),
                  child: Row(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      SizedBox(
                        width: 21,
                        child: e.key == value
                            ? Icon(
                                LucideIcons.check,
                                size: 15,
                                color: t.accentBright,
                              )
                            : null,
                      ),
                      Flexible(child: Text(e.value)),
                    ],
                  ),
                ),
              ),
          ],
        ),
      ),
      anchor: (open, toggle, focus) => Semantics(
        label: label,
        expanded: open,
        child: RwAction(
          radius: 12,
          background: t.l1,
          border: t.border,
          focusNode: focus,
          onPressed: onChanged == null ? null : toggle,
          child: Container(
            width: width,
            padding: const EdgeInsets.symmetric(horizontal: 11, vertical: 6),
            constraints: BoxConstraints(
              minHeight: math.max(
                t.menuRow,
                MediaQuery.sizeOf(context).width < 560 ? 36 : 32,
              ),
            ),
            child: Row(
              mainAxisSize: MainAxisSize.min,
              mainAxisAlignment: MainAxisAlignment.spaceBetween,
              children: [
                Flexible(
                  child: Text(
                    current,
                    style: TextStyle(fontSize: t.uiSize - 1),
                  ),
                ),
                const SizedBox(width: 9),
                Icon(LucideIcons.chevronDown, size: 14, color: t.secondary),
              ],
            ),
          ),
        ),
      ),
    );
  }
}

class Tick extends StatelessWidget {
  const Tick({
    super.key,
    required this.selected,
    required this.label,
    required this.onTap,
    this.switchStyle = false,
  });
  final bool selected, switchStyle;
  final String label;
  final VoidCallback? onTap;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Semantics(
      label: label,
      toggled: switchStyle ? selected : null,
      checked: switchStyle ? null : selected,
      child: RwAction(
        onPressed: onTap,
        ripple: false,
        child: Padding(
          padding: EdgeInsets.symmetric(
            horizontal: switchStyle ? 0 : 8,
            vertical: 8,
          ),
          child: Container(
            width: switchStyle ? 44 : 18,
            height: switchStyle ? 22 : 18,
            alignment: selected ? Alignment.centerRight : Alignment.centerLeft,
            decoration: BoxDecoration(
              color: selected ? t.accent : t.l1,
              border: Border.all(color: selected ? t.accent : t.border2),
              borderRadius: BorderRadius.circular(switchStyle ? 12 : 5),
            ),
            child: switchStyle
                ? Container(
                    width: 16,
                    height: 16,
                    margin: const EdgeInsets.symmetric(horizontal: 2),
                    decoration: BoxDecoration(
                      shape: BoxShape.circle,
                      color: selected ? t.accentInk : t.secondary,
                    ),
                  )
                : selected
                ? Icon(LucideIcons.check, size: 16, color: t.accentInk)
                : null,
          ),
        ),
      ),
    );
  }
}

class Section extends StatelessWidget {
  const Section(this.title, this.children, {super.key, this.trailing});
  final String title;
  final List<Widget> children;
  final Widget? trailing;
  @override
  Widget build(BuildContext context) {
    final height = MediaQuery.sizeOf(context).height;
    return Padding(
      padding: EdgeInsets.only(
        top: height <= 440 ? 24 : (height * .05).clamp(32, 48),
      ),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Padding(
            padding: EdgeInsets.only(bottom: trailing == null ? 12 : 5),
            child: Row(
              children: [
                Expanded(
                  child: Semantics(
                    header: true,
                    child: Text(
                      title,
                      style: const TextStyle(fontWeight: FontWeight.w600),
                    ),
                  ),
                ),
                if (trailing != null)
                  Flexible(
                    child: Align(
                      alignment: Alignment.centerRight,
                      child: trailing,
                    ),
                  ),
              ],
            ),
          ),
          ...children,
        ],
      ),
    );
  }
}

class SettingRow extends StatelessWidget {
  const SettingRow(
    this.title,
    this.note,
    this.control, {
    super.key,
    this.stack = false,
    this.narrowStack = false,
    this.extra,
    this.dense = false,
  });
  final String title, note;
  final Widget? control, extra;
  final bool stack, narrowStack, dense;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final copy = Column(
      crossAxisAlignment: CrossAxisAlignment.start,
      mainAxisSize: MainAxisSize.min,
      children: [
        Text(title, style: const TextStyle(fontWeight: FontWeight.w500)),
        if (note.isNotEmpty) ...[const SizedBox(height: 2), Detail(note)],
        if (extra != null) extra!,
      ],
    );
    return Container(
      constraints: BoxConstraints(minHeight: 64 + 2 * t.density),
      decoration: BoxDecoration(
        border: Border(top: BorderSide(color: t.border)),
      ),
      padding: EdgeInsets.symmetric(
        vertical: (stack ? 16 : 11) + t.density / 2,
      ),
      child: LayoutBuilder(
        builder: (context, b) {
          final scale = MediaQuery.textScalerOf(context).scale(t.uiSize) / 14;
          final effective = b.maxWidth / scale;
          final vertical =
              stack ||
              narrowStack && effective < 515 ||
              !dense && effective < 272 ||
              effective < 178;
          if (control == null)
            return Align(alignment: Alignment.centerLeft, child: copy);
          if (vertical)
            return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              mainAxisSize: MainAxisSize.min,
              children: [copy, const SizedBox(height: 12), control!],
            );
          return Row(
            children: [
              Expanded(child: copy),
              SizedBox(
                width: dense
                    ? 8
                    : b.maxWidth < 510
                    ? 12
                    : 20,
              ),
              ConstrainedBox(
                constraints: BoxConstraints(
                  maxWidth: b.maxWidth * (dense ? .72 : .55),
                ),
                child: control!,
              ),
            ],
          );
        },
      ),
    );
  }
}

/// A modal owned by a particular snapshot. Remove only this route if the
/// snapshot changes while the prompt is open, including on page disposal.
class SettingsPrompt {
  RawDialogRoute<dynamic>? _route;
  bool get open => _route != null;
  void dismiss() {
    final route = _route;
    _route = null;
    if (route == null) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (route.isActive) route.navigator?.removeRoute(route);
    });
  }

  Future<T?> show<T>(
    BuildContext context,
    String title,
    WidgetBuilder content,
  ) async {
    if (open) return null;
    final navigator = Navigator.of(context);
    final route = SettingsPopupRoute<T>(
      owner: context,
      pageBuilder: (_, _, _) => Builder(
        builder: (context) {
          final t = context.rw;
          return SafeArea(
            child: Padding(
              padding:
                  MediaQuery.viewInsetsOf(context) + const EdgeInsets.all(14),
              child: Center(
                child: Material(
                  animationDuration: Duration.zero,
                  color: t.l3,
                  shape: RoundedRectangleBorder(
                    borderRadius: BorderRadius.circular(16),
                    side: BorderSide(color: t.border2),
                  ),
                  clipBehavior: Clip.antiAlias,
                  child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 420),
                    child: RwScrollView(
                      padding: const EdgeInsets.all(22),
                      child: DefaultTextStyle(
                        style: settingsText(context),
                        child: Column(
                          crossAxisAlignment: CrossAxisAlignment.stretch,
                          mainAxisSize: MainAxisSize.min,
                          children: [
                            Semantics(
                              header: true,
                              child: Text(
                                title,
                                style: TextStyle(
                                  fontSize: t.bodySize + 1,
                                  fontWeight: FontWeight.w600,
                                ),
                              ),
                            ),
                            const SizedBox(height: 10),
                            Builder(builder: content),
                          ],
                        ),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );
        },
      ),
    );
    _route = route;
    final result = await navigator.push(route);
    if (_route != route) return null;
    _route = null;
    return result;
  }

  Future<bool> confirm(
    BuildContext context, {
    required String title,
    required String message,
    required String action,
    String detail = '',
    bool danger = true,
  }) async {
    return await show<bool>(
          context,
          title,
          (ctx) => Column(
            crossAxisAlignment: CrossAxisAlignment.start,
            mainAxisSize: MainAxisSize.min,
            children: [
              if (detail.isNotEmpty) ...[
                Detail(detail),
                const SizedBox(height: 8),
              ],
              Text(message),
              const SizedBox(height: 18),
              Align(
                alignment: Alignment.centerRight,
                child: Wrap(
                  spacing: 8,
                  runSpacing: 6,
                  alignment: WrapAlignment.end,
                  children: [
                    RwButton(
                      label: '取消',
                      autofocus: true,
                      onPressed: () => Navigator.pop(ctx, false),
                    ),
                    RwButton(
                      label: action,
                      danger: danger,
                      primary: !danger,
                      onPressed: () => Navigator.pop(ctx, true),
                    ),
                  ],
                ),
              ),
            ],
          ),
        ) ==
        true;
  }
}
