import '../core/channel.dart';
import '../design/components.dart';
import 'overview.dart';
import 'usage.dart';

/// Features share the workbench's back navigation and a single content area.
class MoreFeature {
  const MoreFeature(this.id, this.label, this.build);
  final String id;
  final String label;
  final WidgetBuilder build;
}

class MorePane extends StatefulWidget {
  const MorePane({
    super.key,
    required this.features,
    required this.onBack,
    this.onExpand,
  }) : assert(features.length > 0);

  static List<MoreFeature> localFeatures(
    ClientApi api, {
    required bool controllerOnly,
  }) => [
    MoreFeature(
      'overview',
      '概览',
      (context) => controllerOnly
          ? const Center(child: Text('Token 用量仅在本机工作台可用'))
          : TokenOverview(load: (start, end) => loadTokenDays(api, start, end)),
    ),
  ];

  final List<MoreFeature> features;
  final VoidCallback onBack;
  final VoidCallback? onExpand;

  @override
  State<MorePane> createState() => _MorePaneState();
}

class _MorePaneState extends State<MorePane> {
  late String _id = widget.features.first.id;

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final current = widget.features.firstWhere(
      (f) => f.id == _id,
      orElse: () => widget.features.first,
    );
    final compact = MediaQuery.sizeOf(context).width <= 780;
    return ColoredBox(
      color: t.l0,
      child: Column(
        children: [
          Padding(
            padding: const EdgeInsets.symmetric(horizontal: 10, vertical: 6),
            child: Row(
              children: [
                if (widget.onExpand != null)
                  RwIconButton(
                    icon: LucideIcons.panelLeft,
                    tooltip: '展开侧栏',
                    onPressed: widget.onExpand,
                  ),
                RwIconButton(
                  icon: LucideIcons.arrowLeft,
                  tooltip: compact ? '返回会话列表' : '返回对话',
                  extent: compact ? 40 : 32,
                  onPressed: widget.onBack,
                ),
                const SizedBox(width: 6),
                Text(
                  '更多',
                  style: TextStyle(
                    fontSize: t.bodySize,
                    color: t.text,
                    fontWeight: FontWeight.w600,
                  ),
                ),
                const SizedBox(width: 18),
                Expanded(
                  child: SingleChildScrollView(
                    scrollDirection: Axis.horizontal,
                    primary: false,
                    child: Row(
                      children: [
                        for (final feature in widget.features)
                          RwAction(
                            selected: feature.id == current.id,
                            onPressed: () => setState(() => _id = feature.id),
                            foreground: feature.id == current.id
                                ? t.accentBright
                                : t.secondary,
                            child: Padding(
                              padding: EdgeInsets.symmetric(
                                horizontal: 12,
                                vertical: compact ? 10 : 6,
                              ),
                              child: Text(
                                feature.label,
                                style: TextStyle(fontSize: t.uiSize),
                              ),
                            ),
                          ),
                      ],
                    ),
                  ),
                ),
              ],
            ),
          ),
          Expanded(
            child: KeyedSubtree(
              key: ValueKey(current.id),
              child: current.build(context),
            ),
          ),
        ],
      ),
    );
  }
}
