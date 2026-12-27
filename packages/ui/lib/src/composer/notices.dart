import '../design/components.dart';

import 'composer_data.dart';
import 'panels.dart';

class QueueNotice extends StatelessWidget {
  const QueueNotice({
    super.key,
    required this.data,
    required this.onUpdate,
    required this.disabled,
  });
  final ComposerData data;
  final void Function(QueueEntry row, String action) onUpdate;
  final bool Function(QueueEntry row) disabled;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Container(
      decoration: composerSurface(context, card: true),
      padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: [
          if (data.queueUnknown)
            const ComposerMessage('排队消息暂不可用，草稿会保留。', warning: true),
          for (final row in data.queue)
            Row(
              children: [
                Text(
                  '后续',
                  style: TextStyle(color: t.secondary, fontSize: t.captionSize),
                ),
                const SizedBox(width: 10),
                Expanded(
                  child: Tooltip(
                    message: row.text,
                    child: Text(
                      row.text.isEmpty ? '[队列消息]' : row.text,
                      overflow: TextOverflow.ellipsis,
                      maxLines: 1,
                      style: TextStyle(color: t.text, fontSize: t.uiSize),
                    ),
                  ),
                ),
                if (row.guide)
                  RwButton(
                    label: '引导',
                    compact: true,
                    onPressed: disabled(row)
                        ? null
                        : () => onUpdate(row, 'steer'),
                  ),
                if (row.remove)
                  Tooltip(
                    message: '撤销排队',
                    child: RwButton(
                      label: '移除',
                      compact: true,
                      onPressed: disabled(row)
                          ? null
                          : () => onUpdate(row, 'remove'),
                    ),
                  ),
              ],
            ),
          if (data.expiredCount > 0)
            ComposerMessage('上次排队的 ${data.expiredCount} 条消息已失效，不会自动发送。'),
        ],
      ),
    );
  }
}

class NoticeCard extends StatelessWidget {
  const NoticeCard(
    this.title,
    this.description, {
    super.key,
    this.actions = const [],
    this.locked = false,
  });
  final String title, description;
  final List<Widget> actions;
  final bool locked;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Container(
      decoration: composerSurface(context, card: true),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      child: Column(
        mainAxisSize: MainAxisSize.min,
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          Row(
            children: [
              if (locked) ...[
                Icon(LucideIcons.lockKeyhole, size: 14, color: t.secondary),
                const SizedBox(width: 6),
              ],
              Expanded(
                child: Text(
                  title,
                  style: TextStyle(
                    fontSize: t.uiSize - 1,
                    height: 1.55,
                    color: t.text,
                    fontWeight: FontWeight.w600,
                  ),
                ),
              ),
            ],
          ),
          const SizedBox(height: 4),
          Text(
            description,
            style: TextStyle(
              color: t.secondary,
              fontSize: t.uiSize - 1,
              height: 1.55,
            ),
          ),
          if (actions.isNotEmpty) ...[
            const SizedBox(height: 8),
            Wrap(spacing: 6, runSpacing: 4, children: actions),
          ],
        ],
      ),
    );
  }
}

class ReadOnlyStrip extends StatelessWidget {
  const ReadOnlyStrip(
    this.data, {
    super.key,
    required this.extent,
    required this.inset,
  });
  final ComposerData data;
  final double extent, inset;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Container(
      decoration: composerSurface(context),
      padding: EdgeInsets.all(inset),
      constraints: BoxConstraints(minHeight: extent + inset * 2 + 2),
      child: Row(
        children: [
          if (data.settings.hasPermissions) ...[
            const SizedBox(width: 7),
            Icon(LucideIcons.shield, size: 17, color: t.secondary),
            const SizedBox(width: 5),
            if (MediaQuery.sizeOf(context).width > 500)
              Flexible(
                child: Text(
                  data.settings.permissionName,
                  maxLines: 1,
                  overflow: TextOverflow.ellipsis,
                  style: TextStyle(fontSize: t.uiSize - 1, color: t.secondary),
                ),
              ),
            const SizedBox(width: 18),
          ],
          Icon(LucideIcons.lockKeyhole, size: 16, color: t.secondary),
          const SizedBox(width: 7),
          Flexible(
            child: Text(
              data.locked ? '外部占用 · 只读' : '只读会话',
              style: TextStyle(fontSize: t.uiSize, color: t.secondary),
            ),
          ),
        ],
      ),
    );
  }
}
