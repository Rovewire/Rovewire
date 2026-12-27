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
      if (!_active || _summary != false || !widget.visible) return;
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
    required this.group,
    required this.focus,
    required this.onClose,
    required this.onOpenPanel,
    required this.onDismiss,
    required this.child,
  });
  final bool docked;
  final FocusNode focus;
  final Object group;
  final VoidCallback onClose, onOpenPanel, onDismiss;
  final Widget child;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    const radius = BorderRadius.all(Radius.circular(16));
    final body = SingleChildScrollView(
      primary: false,
      padding: EdgeInsets.fromLTRB(12, docked ? 4 : 10, 12, 14),
      child: child,
    );
    return TapRegion(
      groupId: group,
      onTapOutside: docked ? null : (_) => onDismiss(),
      child: Focus(
        focusNode: focus,
        child: Semantics(
          container: true,
          label: docked ? null : '摘要',
          child: DecoratedBox(
            decoration: docked
                ? BoxDecoration(
                    color: t.l0,
                    border: Border(left: BorderSide(color: t.border)),
                  )
                : BoxDecoration(
                    color: t.l3,
                    border: Border.all(color: t.border2),
                    borderRadius: radius,
                    boxShadow: [
                      BoxShadow(
                        color: Colors.black.withValues(
                          alpha: t.dark ? .28 : .11,
                        ),
                        blurRadius: 24,
                        offset: const Offset(0, 6),
                      ),
                    ],
                  ),
            child: DefaultTextStyle(
              style: TextStyle(
                fontFamily: t.font,
                fontFamilyFallback: RwTokens.fallback,
                color: t.text,
                fontSize: t.uiSize,
                height: 1.4,
              ),
              child: docked
                  ? Column(
                      children: [
                        SizedBox(
                          height: 54,
                          child: Padding(
                            padding: const EdgeInsets.only(left: 17, right: 10),
                            child: Row(
                              children: [
                                Expanded(
                                  child: Semantics(
                                    header: true,
                                    child: Text(
                                      '摘要',
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: TextStyle(
                                        fontSize: t.uiSize + 1,
                                        fontWeight: FontWeight.w600,
                                      ),
                                    ),
                                  ),
                                ),
                                _SummaryButton(
                                  onTap: onClose,
                                  selected: true,
                                  group: group,
                                ),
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
                        ),
                        Expanded(child: body),
                      ],
                    )
                  : ClipRRect(borderRadius: radius, child: body),
            ),
          ),
        ),
      ),
    );
  }
}
