import 'dart:math' as math;

import 'package:flutter/services.dart' show KeyUpEvent, LogicalKeyboardKey;

import '../design/components.dart';

enum PopupKind { candidates, permissions, models, modes, send }

/// The anchor stays mounted when a popup opens. Its geometry is measured in
/// the overlay's coordinates so a sidebar resize never detaches the menu.
class ComposerAnchor extends StatefulWidget {
  const ComposerAnchor({
    super.key,
    required this.kind,
    required this.animateExit,
    required this.child,
    required this.panel,
    required this.close,
    required this.extent,
    required this.inset,
    required this.margin,
  });
  final PopupKind? kind;
  final bool animateExit;
  final Widget child;
  final Widget? panel;
  final VoidCallback close;
  final double extent, inset, margin;

  @override
  State<ComposerAnchor> createState() => _ComposerAnchorState();
}

class _ComposerAnchorState extends State<ComposerAnchor> {
  // Keep the anchor mounted, but don't leave an empty full-screen overlay
  // above the editor. On Web, dismissing a tooltip can otherwise reorder
  // the editor's semantics node and blur the active textarea.
  final portal = OverlayPortalController();

  bool get _hasPanel => widget.panel != null || _leaving != null;

  OverlayPortalController _syncPortal() {
    if (portal.isShowing != _hasPanel) {
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (!mounted || portal.isShowing == _hasPanel) return;
        if (_hasPanel) {
          portal.show();
        } else {
          portal.hide();
        }
      });
    }
    return portal;
  }

  final group = Object();
  ({PopupKind kind, Widget panel})? _leaving;
  bool _reduced = false;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _reduced = _skipMotion(context);
    if (_reduced) _leaving = null;
  }

  @override
  void didUpdateWidget(ComposerAnchor oldWidget) {
    super.didUpdateWidget(oldWidget);
    // Only a deliberate dismissal fades out. A new edit, authorization
    // change, or disconnection removes obsolete content synchronously.
    if (widget.kind != null || !widget.animateExit || _reduced) {
      _leaving = null;
    } else if (oldWidget.kind != null && oldWidget.panel != null) {
      _leaving = (kind: oldWidget.kind!, panel: oldWidget.panel!);
    }
  }

  void _dismissed() {
    if (mounted && _leaving != null) setState(() => _leaving = null);
  }

  @override
  Widget build(BuildContext context) => OverlayPortal.overlayChildLayoutBuilder(
    controller: _syncPortal(),
    overlayChildBuilder: (context, info) {
      final kind = widget.kind ?? _leaving?.kind;
      final content = widget.panel ?? _leaving?.panel;
      if (kind == null || content == null) return const SizedBox.shrink();
      if (kind == PopupKind.modes)
        return _modeDialog(context, info.overlaySize, content);
      final origin = MatrixUtils.transformPoint(
        info.childPaintTransform,
        Offset.zero,
      );
      final size = info.childSize;
      final candidates = kind == PopupKind.candidates;
      final bottom = candidates
          ? origin.dy - 8
          : origin.dy +
                size.height -
                widget.extent -
                widget.inset -
                (kind == PopupKind.send ? 14 : 15);
      final width = math.min(size.width, switch (kind) {
        PopupKind.candidates => size.width,
        PopupKind.models => 304.0,
        PopupKind.modes => 376.0,
        PopupKind.permissions => 300.0,
        PopupKind.send => 222.0,
      });
      final start = switch (kind) {
        PopupKind.candidates => 0.0,
        PopupKind.permissions => widget.inset + 1,
        PopupKind.modes => (size.width - width) / 2,
        _ =>
          size.width -
              width -
              widget.extent -
              widget.inset -
              (kind == PopupKind.models ? 7 : -4),
      };
      final height = math.max(
        0.0,
        math.min(
          kind == PopupKind.candidates ? 260.0 : 400.0,
          bottom - MediaQuery.paddingOf(context).top - 8,
        ),
      );
      final left = start.clamp(0.0, size.width - width);
      final roomRight = size.width - left - width + widget.margin - 16;
      final openLeft = roomRight < 144;
      final room = openLeft ? left + widget.margin - 16 : roomRight;
      final split =
          kind == PopupKind.models &&
          room >= 144 &&
          size.width + 2 * widget.margin >= 500 &&
          size.width - 2 * widget.inset >= 390;
      final extra = split ? math.min(190.0, room) + 8 : 0.0;
      final panel = kind == PopupKind.models
          ? ModelPopupLayout(
              width: width,
              extra: extra,
              openLeft: openLeft,
              child: content,
            )
          : _PopupSurface(ownsScroll: candidates, child: content);
      return Stack(
        children: [
          Positioned(
            left: origin.dx + left - (openLeft ? extra : 0.0),
            bottom: info.overlaySize.height - bottom,
            width: width + extra,
            child: Align(
              heightFactor: 1,
              alignment: openLeft
                  ? Alignment.bottomRight
                  : Alignment.bottomLeft,
              child: TapRegion(
                groupId: group,
                child: TextFieldTapRegion(
                  child: ComposerReveal(
                    key: ValueKey(kind),
                    visible: _leaving == null,
                    onDismissed: _dismissed,
                    child: ConstrainedBox(
                      constraints: BoxConstraints(maxHeight: height),
                      child: candidates
                          ? ExcludeFocus(child: panel)
                          : _MenuFocus(close: widget.close, child: panel),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ],
      );
    },
    child: TapRegion(
      groupId: group,
      onTapOutside: widget.panel == null || widget.kind == PopupKind.modes
          ? null
          : (_) => widget.close(),
      child: TextFieldTapRegion(child: widget.child),
    ),
  );

  Widget _modeDialog(BuildContext context, Size size, Widget content) {
    final t = context.rw;
    final short = size.height <= 420;
    return Stack(
      children: [
        Positioned.fill(
          child: ComposerReveal(
            sheet: true,
            visible: _leaving == null,
            offset: 0,
            child: ModalBarrier(
              onDismiss: widget.close,
              semanticsLabel: '关闭执行模式',
              color: Colors.black.withValues(alpha: t.dark ? .54 : .24),
            ),
          ),
        ),
        SafeArea(
          child: Padding(
            padding: EdgeInsets.fromLTRB(
              14,
              5,
              14,
              5 + MediaQuery.viewInsetsOf(context).bottom,
            ),
            child: Center(
              child: Semantics(
                scopesRoute: true,
                namesRoute: true,
                label: '执行模式',
                explicitChildNodes: true,
                child: ComposerReveal(
                  sheet: true,
                  visible: _leaving == null,
                  onDismissed: _dismissed,
                  child: Container(
                    key: const ValueKey('composer-mode-dialog'),
                    width: 376,
                    constraints: BoxConstraints(
                      maxHeight: short
                          ? math.max(0, size.height - 10)
                          : size.height * .9,
                    ),
                    decoration: composerSurface(context).copyWith(
                      color: t.l2,
                      border: Border.all(color: t.border2),
                      boxShadow: _shadow(context),
                    ),
                    padding: short
                        ? const EdgeInsets.fromLTRB(10, 4, 10, 8)
                        : const EdgeInsets.fromLTRB(16, 14, 16, 16),
                    child: _MenuFocus(
                      close: widget.close,
                      child: RwScrollView(child: content),
                    ),
                  ),
                ),
              ),
            ),
          ),
        ),
      ],
    );
  }
}

List<BoxShadow> _shadow(BuildContext context) => [
  BoxShadow(
    color: const Color(
      0xff0f172a,
    ).withValues(alpha: context.rw.dark ? .12 : .13),
    blurRadius: 24,
    offset: const Offset(0, 8),
  ),
];

class _PopupSurface extends StatelessWidget {
  const _PopupSurface({required this.child, this.ownsScroll = false});
  final Widget child;
  final bool ownsScroll;

  @override
  Widget build(BuildContext context) => Container(
    decoration: BoxDecoration(
      color: context.rw.l3,
      border: Border.all(color: context.rw.border2),
      borderRadius: BorderRadius.circular(RwTokens.medium),
      boxShadow: _shadow(context),
    ),
    child: ownsScroll
        ? Padding(padding: const EdgeInsets.all(6), child: child)
        : RwScrollView(padding: const EdgeInsets.all(6), child: child),
  );
}

/// Retain the anchored list and its scroll position while the level pane opens.
/// A narrow conversation uses the same space for both steps.
class ModelPopupLayout extends InheritedWidget {
  const ModelPopupLayout({
    super.key,
    required this.width,
    required this.extra,
    required this.openLeft,
    required super.child,
  });
  final double width, extra;
  final bool openLeft;

  @override
  bool updateShouldNotify(ModelPopupLayout oldWidget) =>
      oldWidget.width != width ||
      oldWidget.extra != extra ||
      oldWidget.openLeft != openLeft;

  Widget panes(Widget main, Widget? levels) {
    final side = levels != null && extra > 0;
    return Row(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.end,
      textDirection: openLeft ? TextDirection.rtl : TextDirection.ltr,
      children: [
        SizedBox(
          width: width,
          child: ExcludeFocus(
            excluding: side,
            child: _PopupSurface(
              child: levels != null && !side ? levels : main,
            ),
          ),
        ),
        if (side) ...[
          const SizedBox(width: 8),
          SizedBox(
            width: extra - 8,
            child: ComposerReveal(child: _PopupSurface(child: levels)),
          ),
        ],
      ],
    );
  }
}

bool _skipMotion(BuildContext context) =>
    context.rw.reducedMotion ||
    (MediaQuery.maybeDisableAnimationsOf(context) ?? false);

class ComposerReveal extends StatefulWidget {
  const ComposerReveal({
    super.key,
    required this.child,
    this.sheet = false,
    this.visible = true,
    this.offset,
    this.onDismissed,
  });
  final Widget child;
  final bool sheet, visible;
  final double? offset;
  final VoidCallback? onDismissed;
  @override
  State<ComposerReveal> createState() => _ComposerRevealState();
}

class _ComposerRevealState extends State<ComposerReveal>
    with SingleTickerProviderStateMixin {
  late final _progress = AnimationController(vsync: this);
  bool? _target;

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    _sync();
  }

  @override
  void didUpdateWidget(ComposerReveal oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.visible != widget.visible) _sync();
  }

  void _sync() {
    final visible = widget.visible;
    final end = visible ? 1.0 : 0.0;
    final t = context.rw;
    final duration = widget.sheet
        ? t.panel
        : visible
        ? t.fast
        : t.exit;
    if (_skipMotion(context) || duration == Duration.zero) {
      _target = visible;
      _progress.value = end;
      return;
    }
    if (_target == visible) return;
    _target = visible;
    // Retarget from the current painted value, including after a rapid
    // reopen. A cancelled TickerFuture never dismisses the new menu.
    final distance = (end - _progress.value).abs();
    final motion = _progress.animateTo(
      end,
      duration: duration * distance,
      curve: widget.sheet ? RwTokens.panelCurve : RwTokens.quickCurve,
    );
    if (!visible)
      motion.then((_) {
        if (mounted && !widget.visible) widget.onDismissed?.call();
      });
  }

  @override
  void dispose() {
    _progress.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => IgnorePointer(
    ignoring: !widget.visible,
    child: ExcludeSemantics(
      excluding: !widget.visible,
      child: ExcludeFocus(
        excluding: !widget.visible,
        child: AnimatedBuilder(
          animation: _progress,
          child: widget.child,
          builder: (_, child) => Opacity(
            opacity: _progress.value,
            child: Transform.translate(
              offset: Offset(
                0,
                (1 - _progress.value) *
                    (widget.offset ?? (widget.sheet ? 5 : 4)),
              ),
              child: child,
            ),
          ),
        ),
      ),
    ),
  );
}

class _MenuFocus extends StatefulWidget {
  const _MenuFocus({required this.close, required this.child});
  final VoidCallback close;
  final Widget child;

  @override
  State<_MenuFocus> createState() => _MenuFocusState();
}

class _MenuFocusState extends State<_MenuFocus> {
  final scope = FocusScopeNode(debugLabel: 'Composer menu');

  @override
  void initState() {
    super.initState();
    // Autofocus alone leaves Home and arrows in an already focused draft.
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted) scope.requestFocus();
    });
  }

  @override
  void dispose() {
    scope.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => FocusScope(
    node: scope,
    onKeyEvent: (node, event) {
      if (event is KeyUpEvent) return KeyEventResult.ignored;
      final key = event.logicalKey;
      if (key == LogicalKeyboardKey.escape) {
        widget.close();
        return KeyEventResult.handled;
      }
      if (!const [
        LogicalKeyboardKey.arrowDown,
        LogicalKeyboardKey.arrowUp,
        LogicalKeyboardKey.home,
        LogicalKeyboardKey.end,
      ].contains(key))
        return KeyEventResult.ignored;
      final choices = node.traversalDescendants
          .where((n) => n.canRequestFocus)
          .toList();
      if (choices.isEmpty) return KeyEventResult.handled;
      final current = choices.indexWhere((entry) => entry.hasFocus);
      final index = key == LogicalKeyboardKey.home
          ? 0
          : key == LogicalKeyboardKey.end
          ? choices.length - 1
          : key == LogicalKeyboardKey.arrowUp
          ? (current <= 0 ? choices.length - 1 : current - 1)
          : (current + 1) % choices.length;
      final next = choices[index];
      next.requestFocus();
      if (next.context != null)
        Scrollable.ensureVisible(next.context!, alignment: .5);
      return KeyEventResult.handled;
    },
    child: widget.child,
  );
}

class PanelLabel extends StatelessWidget {
  const PanelLabel(this.text, {super.key, this.warn = false});
  final String text;
  final bool warn;
  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 4),
    child: Text(
      text,
      style: TextStyle(
        fontSize: context.rw.captionSize,
        height: 1.4,
        color: warn ? context.rw.warn : context.rw.secondary,
      ),
    ),
  );
}

class PanelRow extends StatelessWidget {
  const PanelRow(
    this.title, {
    super.key,
    required this.onPressed,
    this.description = '',
    this.suffix = '',
    this.selected = false,
    this.forward = false,
    this.mono = false,
    this.modelOption = false,
    this.minHeight,
    this.leading,
  });
  final String title, description, suffix;
  final VoidCallback? onPressed;
  final bool selected, forward, mono, modelOption;
  final Widget? leading;
  final double? minHeight;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final readOnlyModel = modelOption && onPressed == null;
    final color = selected && !mono && !readOnlyModel ? t.accentBright : t.text;
    final tag = suffix == '不可用' || suffix == '不可选';
    final content = Container(
      constraints: BoxConstraints(
        minHeight:
            minHeight ??
            (MediaQuery.sizeOf(context).width <= 780
                ? 40
                : t.menuRow - (mono ? 1 : 0)),
      ),
      padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
      child: LayoutBuilder(
        builder: (context, box) => Row(
          children: [
            if (leading != null) ...[leading!, const SizedBox(width: 6)],
            Expanded(
              child: Column(
                crossAxisAlignment: CrossAxisAlignment.start,
                mainAxisSize: MainAxisSize.min,
                children: [
                  Text(
                    title,
                    maxLines: mono ? 1 : null,
                    overflow: mono ? TextOverflow.ellipsis : null,
                    style: TextStyle(
                      fontSize: mono ? t.uiSize - 1 : t.uiSize,
                      height: 1.36,
                      color: selected ? color : null,
                      fontFamily: mono ? t.mono : null,
                      letterSpacing: 0,
                      fontFamilyFallback: mono
                          ? [t.font, ...RwTokens.fallback]
                          : RwTokens.fallback,
                      fontWeight: mono ? FontWeight.w600 : FontWeight.w400,
                    ),
                  ),
                  if (description.isNotEmpty)
                    Text(
                      description,
                      style: TextStyle(
                        fontSize: t.captionSize,
                        color: t.secondary,
                        height: 1.4,
                      ),
                    ),
                ],
              ),
            ),
            if (suffix.isNotEmpty) ...[
              const SizedBox(width: 6),
              Container(
                constraints: BoxConstraints(maxWidth: box.maxWidth * .42),
                padding: tag
                    ? const EdgeInsets.symmetric(horizontal: 5, vertical: 1)
                    : null,
                decoration: tag
                    ? BoxDecoration(
                        borderRadius: BorderRadius.circular(8),
                        border: Border.all(color: t.border),
                      )
                    : null,
                child: Text(
                  suffix,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(
                    color: t.secondary,
                    fontSize: t.captionSize,
                    height: 1.4,
                  ),
                ),
              ),
            ],
            if (selected && !mono) ...[
              const SizedBox(width: 5),
              Icon(LucideIcons.check, size: 13, color: color),
            ],
            if (forward) ...[
              const SizedBox(width: 5),
              const Icon(LucideIcons.chevronRight, size: 13),
            ],
          ],
        ),
      ),
    );
    // A selected value still communicates the active policy when it cannot
    // be selected again. Keep that label readable without making it actionable.
    if (selected && onPressed == null) {
      return Semantics(
        button: true,
        selected: true,
        enabled: false,
        child: DecoratedBox(
          decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(RwTokens.small),
            color: readOnlyModel ? t.active : t.accentSoft,
          ),
          child: content,
        ),
      );
    }
    return RwAction(
      onPressed: onPressed,
      selected: selected,
      ripple: false,
      scale: false,
      foreground: color,
      child: content,
    );
  }
}

class ComposerMessage extends StatelessWidget {
  const ComposerMessage(
    this.text, {
    super.key,
    this.onClose,
    this.warning = false,
  });
  final String text;
  final VoidCallback? onClose;
  final bool warning;
  @override
  Widget build(BuildContext context) => Semantics(
    liveRegion: true,
    child: Row(
      children: [
        Expanded(
          child: Padding(
            padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 5),
            child: Text(
              text,
              style: TextStyle(
                color: warning ? context.rw.warn : context.rw.secondary,
                fontSize: context.rw.uiSize - 1,
                height: 1.45,
              ),
            ),
          ),
        ),
        if (onClose != null)
          RwIconButton(
            icon: LucideIcons.x,
            tooltip: '关闭提示',
            onPressed: onClose,
            size: 13,
            extent: 28,
          ),
      ],
    ),
  );
}

BoxDecoration composerSurface(
  BuildContext context, {
  bool focus = false,
  bool card = false,
}) => BoxDecoration(
  color: card ? context.rw.l2 : context.rw.composer,
  borderRadius: BorderRadius.circular(card ? RwTokens.medium : RwTokens.large),
  border: Border.all(
    color: focus
        ? context.rw.accentBright
        : card
        ? context.rw.border2
        : context.rw.border,
  ),
);

Widget composerField(
  BuildContext context, {
  required TextEditingController controller,
  required String label,
  required String hint,
  FocusNode? focusNode,
  bool readOnly = false,
  int maxLines = 1,
  double? size,
  VoidCallback? onTap,
}) {
  final t = context.rw;
  final style = TextStyle(
    color: t.text,
    fontSize: size ?? t.bodySize,
    height: 1.55,
    letterSpacing: 0,
    fontFamily: t.font,
    fontFamilyFallback: RwTokens.fallback,
  );
  return Semantics(
    label: label,
    child: RwScrollArea(
      builder: (wheel) => TextField(
        scrollController: wheel,
        controller: controller,
        // Drafts and interaction answers must stay out of browser autofill forms.
        autofillHints: null,
        focusNode: focusNode,
        readOnly: readOnly,
        onTap: onTap,
        keyboardType: maxLines == 1
            ? TextInputType.text
            : TextInputType.multiline,
        minLines: 1,
        maxLines: maxLines,
        cursorColor: t.accentBright,
        cursorWidth: 1.5,
        style: style,
        strutStyle: StrutStyle.fromTextStyle(style, forceStrutHeight: true),
        decoration: InputDecoration(
          border: InputBorder.none,
          enabledBorder: InputBorder.none,
          focusedBorder: InputBorder.none,
          isCollapsed: true,
          filled: false,
          contentPadding: EdgeInsets.zero,
          hintText: hint,
          hintStyle: style.copyWith(color: t.muted),
          hintMaxLines: 1,
        ),
      ),
    ),
  );
}
