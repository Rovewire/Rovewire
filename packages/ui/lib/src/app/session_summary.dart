part of 'session_pane.dart';

extension _SessionSummaryActions on SessionPaneState {
  void _openSummary() {
    if (!_active) return;
    final origin = FocusManager.instance.primaryFocus;
    _summaryOrigin = origin == null ? null : WeakReference(origin);
    _updateSummary(true);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (_active &&
          _renderSummary &&
          !_closingSummary &&
          _summaryFocus.canRequestFocus &&
          _summaryFocus.context != null) {
        _summaryFocus.requestFocus();
      }
    });
  }

  void _closeSummary({bool restoreFocus = false}) {
    if (!_active || !_renderSummary || _closingSummary) return;
    final node = _summaryOrigin?.target;
    _summaryOrigin = null;
    _updateSummary(false);
    if (!restoreFocus) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!_active || !widget.visible || (_renderSummary && !_closingSummary))
        return;
      final target = node?.context?.mounted == true && node!.canRequestFocus
          ? node
          : _summaryButton;
      if (target.canRequestFocus && target.context != null)
        target.requestFocus();
    });
  }
}

class _SummaryButton extends StatelessWidget {
  const _SummaryButton({
    required this.onTap,
    required this.selected,
    required this.group,
    this.focusNode,
  });
  final VoidCallback onTap;
  final bool selected;
  final Object group;
  final FocusNode? focusNode;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final title = selected ? '关闭摘要' : '摘要';
    return TapRegion(
      groupId: group,
      child: Tooltip(
        message: title,
        excludeFromSemantics: true,
        child: Semantics(
          label: title,
          expanded: selected,
          child: RwAction(
            focusNode: focusNode,
            onPressed: onTap,
            foreground: t.secondary,
            selected: selected,
            background: selected ? t.l2 : Colors.transparent,
            ripple: false,
            child: SizedBox.square(
              dimension: 32,
              child: Center(
                child: CustomPaint(
                  size: const Size.square(19),
                  painter: _SummaryMark(selected ? t.text : t.secondary),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }
}

/// Context belongs to the conversation. A rail reserves one column; a card
/// sits below the same button and leaves the conversation visible.
class SessionSummary extends StatelessWidget {
  const SessionSummary({
    super.key,
    required this.docked,
    double? dockFraction,
    required this.group,
    required this.focus,
    required this.onClose,
    required this.onOpenPanel,
    required this.onDismiss,
    required this.child,
  }) : dockFraction = dockFraction ?? (docked ? 1.0 : 0.0);
  final bool docked;
  final double dockFraction;
  final FocusNode focus;
  final Object group;
  final VoidCallback onClose, onOpenPanel, onDismiss;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final p = dockFraction;
    final radius = BorderRadius.circular(16 * (1 - p));
    final line = Color.lerp(t.border2, t.border, p)!;
    final edge = docked && p == 1
        ? BorderSide.none
        : BorderSide(color: line, width: 1 - p);
    return TapRegion(
      groupId: group,
      onTapOutside: docked ? null : (_) => onDismiss(),
      child: Focus(
        focusNode: focus,
        child: Semantics(
          container: true,
          explicitChildNodes: true,
          label: docked ? null : '摘要',
          child: DecoratedBox(
            decoration: BoxDecoration(
              color: Color.lerp(t.l3, t.l0, p),
              border: Border(
                left: BorderSide(color: line),
                top: edge,
                right: edge,
                bottom: edge,
              ),
              borderRadius: radius,
              boxShadow: [
                if (p < 1)
                  BoxShadow(
                    color: Colors.black.withValues(
                      alpha: (t.dark ? .28 : .11) * (1 - p),
                    ),
                    blurRadius: 24 * (1 - p),
                    offset: Offset(0, 6 * (1 - p)),
                  ),
              ],
            ),
            child: ClipRRect(
              borderRadius: radius,
              child: DefaultTextStyle(
                style: TextStyle(
                  fontFamily: t.font,
                  fontFamilyFallback: RwTokens.fallback,
                  color: t.text,
                  fontSize: t.uiSize,
                  height: 1.4,
                ),
                child: _SummaryExtent(
                  fraction: p,
                  child: Column(
                    mainAxisSize: MainAxisSize.min,
                    children: [
                      if (p > 0)
                        ClipRect(
                          child: Align(
                            heightFactor: p,
                            alignment: Alignment.bottomCenter,
                            child: IgnorePointer(
                              ignoring: !docked,
                              child: ExcludeFocus(
                                excluding: !docked,
                                child: ExcludeSemantics(
                                  excluding: !docked,
                                  child: Opacity(
                                    opacity: p,
                                    child: _heading(context),
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                      Flexible(
                        key: const ValueKey('summary-body'),
                        child: RwScrollView(
                          padding: EdgeInsets.fromLTRB(12, 10 - 6 * p, 12, 14),
                          child: child,
                        ),
                      ),
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  }

  Widget _heading(BuildContext context) => SizedBox(
    height: 54,
    child: Padding(
      padding: const EdgeInsets.only(left: 17, right: 10),
      child: Row(
        children: [
          Expanded(
            child: Semantics(
              container: true,
              header: true,
              child: Text(
                '摘要',
                maxLines: 1,
                overflow: TextOverflow.ellipsis,
                style: TextStyle(
                  fontSize: context.rw.uiSize + 1,
                  fontWeight: FontWeight.w600,
                ),
              ),
            ),
          ),
          _SummaryButton(onTap: onClose, selected: true, group: group),
          const SizedBox(width: 6),
          RwIconButton(
            icon: LucideIcons.panelRight,
            tooltip: '工作面板',
            onPressed: onOpenPanel,
            extent: 32,
            size: 18,
          ),
        ],
      ),
    ),
  );
}

/// Let the scroll view measure its natural height once. The surface fills the
/// remaining space in proportion to docking, without an intrinsic layout pass.
class _SummaryExtent extends SingleChildRenderObjectWidget {
  const _SummaryExtent({required this.fraction, required super.child});
  final double fraction;

  @override
  _RenderSummaryExtent createRenderObject(BuildContext context) =>
      _RenderSummaryExtent(fraction);

  @override
  void updateRenderObject(
    BuildContext context,
    _RenderSummaryExtent renderObject,
  ) {
    renderObject.fraction = fraction;
  }
}

class _RenderSummaryExtent extends RenderProxyBox {
  _RenderSummaryExtent(this._fraction);
  double _fraction;

  set fraction(double value) {
    if (value == _fraction) return;
    _fraction = value;
    markNeedsLayout();
  }

  Size _expanded(Size child, BoxConstraints box) => box.hasBoundedHeight
      ? Size(
          child.width,
          child.height + (box.maxHeight - child.height) * _fraction,
        )
      : child;

  @override
  Size computeDryLayout(BoxConstraints constraints) =>
      _expanded(super.computeDryLayout(constraints), constraints);

  @override
  void performLayout() {
    super.performLayout();
    size = _expanded(size, constraints);
  }
}
