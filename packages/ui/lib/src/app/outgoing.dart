part of 'session_pane.dart';

/// A read-only copy bridges the time between admission and the corresponding
/// history event. It never carries a resubmit action or an attachment grant.
class _Outgoing extends StatelessWidget {
  const _Outgoing({required this.copies, required this.onCopy});
  final List<Json> copies;
  final Future<void> Function(String)? onCopy;
  @override
  Widget build(BuildContext context) => Column(
    crossAxisAlignment: CrossAxisAlignment.end,
    children: [for (final item in copies) _message(context, item)],
  );

  Widget _message(BuildContext context, Json item) {
    final t = context.rw;
    final failed = item['executionFailed'] == true;
    final kinds = strings(item['fileKinds']);
    final value = string(item['text']);
    final count = kinds.where((kind) => kind == 'image').length;
    final info = [
      if (count > 0) '$count 张图片',
      if (kinds.length > count) '${kinds.length - count} 个文件',
      failed ? '已受理，但执行失败' : '已受理，等待回显',
    ].join(' · ');
    return Container(
      key: ValueKey(item['requestId']),
      margin: const EdgeInsets.only(top: 8),
      decoration: BoxDecoration(
        color: t.bubble,
        borderRadius: BorderRadius.circular(18),
      ),
      padding: const EdgeInsets.fromLTRB(16, 10, 10, 8),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.end,
        mainAxisSize: MainAxisSize.min,
        children: [
          if (value.isNotEmpty)
            SelectableText(
              value,
              maxLines: 8,
              style: TextStyle(
                fontSize: t.bodySize,
                height: 1.6,
                color: t.text,
              ),
            ),
          Wrap(
            alignment: WrapAlignment.end,
            crossAxisAlignment: WrapCrossAlignment.center,
            spacing: 8,
            children: [
              Semantics(
                liveRegion: true,
                child: Text(
                  info,
                  style: TextStyle(
                    color: failed ? t.warn : t.secondary,
                    fontSize: t.captionSize,
                  ),
                ),
              ),
              if (onCopy != null && value.isNotEmpty)
                RwIconButton(
                  icon: LucideIcons.copy,
                  tooltip: '复制已受理的消息',
                  size: 13,
                  extent: 26,
                  onPressed: () => onCopy!(value),
                ),
            ],
          ),
        ],
      ),
    );
  }
}
