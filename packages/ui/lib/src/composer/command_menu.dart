import 'dart:math' as math;

import '../design/components.dart';
import 'candidates.dart';
import 'panels.dart';

/// Keep the editor focused while navigating a potentially large native catalog.
class CommandMenu extends StatefulWidget {
  const CommandMenu({
    super.key,
    required this.agent,
    required this.items,
    required this.selected,
    required this.onPick,
  });

  final String agent;
  final List<Candidate> items;
  final int selected;
  final ValueChanged<Candidate> onPick;

  @override
  State<CommandMenu> createState() => _CommandMenuState();
}

class _CommandMenuState extends State<CommandMenu> {
  final _scroll = RwScrollController(keepScrollOffset: false);

  double get _extent {
    final t = context.rw;
    final touch = MediaQuery.sizeOf(context).width <= 780;
    final text = MediaQuery.textScalerOf(context).scale(t.uiSize);
    return math.max(touch ? 42 : t.menuRow, (text * 1.55 + 10).ceilToDouble());
  }

  @override
  void didUpdateWidget(CommandMenu old) {
    super.didUpdateWidget(old);
    if (old.selected == widget.selected) return;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || !_scroll.hasClients) return;
      final p = _scroll.position;
      if (!p.hasContentDimensions) return;
      final row = _extent, start = widget.selected * row;
      final bottom = start + row - p.viewportDimension;
      final offset = start < p.pixels ? start : math.max(p.pixels, bottom);
      if (offset != p.pixels) {
        _scroll.jumpTo(offset.clamp(p.minScrollExtent, p.maxScrollExtent));
      }
    });
  }

  @override
  void dispose() {
    _scroll.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final agent = widget.agent.isEmpty ? 'Agent' : widget.agent;
    final title = '$agent 命令 · ${widget.items.length}';
    final extent = _extent;
    return Semantics(
      label: title,
      container: true,
      child: LayoutBuilder(
        builder: (context, box) => Column(
          mainAxisSize: MainAxisSize.min,
          crossAxisAlignment: CrossAxisAlignment.stretch,
          children: [
            if (box.maxHeight >= extent * 2)
              ExcludeSemantics(
                child: Padding(
                  padding: const EdgeInsets.fromLTRB(8, 4, 8, 6),
                  child: Text(
                    title,
                    maxLines: 1,
                    overflow: TextOverflow.ellipsis,
                    style: TextStyle(
                      fontSize: context.rw.captionSize,
                      color: context.rw.secondary,
                    ),
                  ),
                ),
              ),
            Flexible(
              child: ListView.builder(
                controller: _scroll,
                shrinkWrap: true,
                padding: EdgeInsets.zero,
                itemExtent: extent,
                itemCount: widget.items.length,
                itemBuilder: (context, index) {
                  final item = widget.items[index];
                  return Tooltip(
                    message: [
                      item.label,
                      if (item.description.isNotEmpty) item.description,
                    ].join('\n'),
                    excludeFromSemantics: true,
                    child: PanelRow(
                      item.label,
                      selected: index == widget.selected,
                      suffix: item.description,
                      mono: true,
                      onPressed: () => widget.onPick(item),
                    ),
                  );
                },
              ),
            ),
          ],
        ),
      ),
    );
  }
}
