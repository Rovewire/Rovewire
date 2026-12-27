part of 'panel.dart';

class _Browser extends StatefulWidget {
  const _Browser({
    required super.key,
    required this.data,
    required this.tab,
    required this.active,
    required this.onAction,
    required this.open,
    required this.onDenied,
    this.onCopy,
  });
  final WorkspaceData data;
  final _Tab tab;
  final bool active;
  final WorkspaceAction onAction;
  final ValueChanged<String> open;
  final VoidCallback onDenied;
  final Future<void> Function(String)? onCopy;
  @override
  State<_Browser> createState() => _BrowserState();
}

class _BrowserState extends State<_Browser> {
  final _tree = GlobalKey<_TreeState>();
  final _previewFocus = FocusNode();
  bool _narrow = false, _hidden = false;
  FilePreview? _file;
  ReadingDocument? _document;
  String? _error;
  String _copyStatus = '';
  Timer? _reset;
  int _readId = 0;
  _Tab get tab => widget.tab;
  String? get path => tab.path;

  @override
  void initState() {
    super.initState();
    _select();
  }

  @override
  void didUpdateWidget(_Browser old) {
    super.didUpdateWidget(old);
    if (tab != old.tab || widget.active != old.active) _select();
  }

  @override
  void dispose() {
    _readId++;
    _reset?.cancel();
    _previewFocus.dispose();
    super.dispose();
  }

  void _select() {
    _readId++;
    _reset?.cancel();
    _copyStatus = '';
    _file = null;
    _document = null;
    _error = null;
    if (widget.active && path != null) _load();
  }

  Future<Json> _readFile(Json input) {
    if (!mounted || !widget.data.canBrowse)
      throw const ClientFailure('grant_denied');
    return _read(widget.onAction, 'workspace', widget.data.request(input));
  }

  Future<void> _load() async {
    final id = ++_readId;
    final target = path!;
    try {
      final result = await _readFile({'action': 'preview', 'path': target});
      if (!mounted || id != _readId) return;
      final preview = FilePreview.decode(target, result);
      final document = preview.format == PreviewFormat.markdown
          ? ReadingDocument.parse(preview.content)
          : null;
      setState(() {
        _file = preview;
        _document = document;
      });
    } catch (error) {
      if (!mounted || id != _readId) return;
      if (_revoked(error)) {
        widget.onDenied();
        return;
      }
      setState(() => _error = _failure(error));
    }
  }

  Future<void> _copy() async {
    final id = _readId;
    String status;
    try {
      await widget.onCopy!(path!);
      status = '已复制';
    } catch (_) {
      status = '未能复制路径';
    }
    if (!mounted || _readId != id) return;
    setState(() => _copyStatus = status);
    _reset?.cancel();
    _reset = Timer(const Duration(milliseconds: 1400), () {
      if (mounted) setState(() => _copyStatus = '');
    });
  }

  bool back() {
    if (!_narrow || path == null || tab.picking) return false;
    setState(() {
      tab.picking = true;
      _hidden = false;
    });
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (mounted && tab.picking) _tree.currentState?.focus();
    });
    return true;
  }

  void _open(String value) {
    setState(() => tab.picking = false);
    widget.open(value);
    if (_narrow)
      WidgetsBinding.instance.addPostFrameCallback((_) {
        if (mounted && path == value && !tab.picking)
          _previewFocus.requestFocus();
      });
  }

  bool get _wrap => tab.wrap ?? _narrow;
  Widget _bar(
    BuildContext context,
    bool treeOnly,
    bool treeVisible,
    double width,
  ) {
    final t = context.rw;
    final title = treeOnly || path == null ? widget.data.label : path!;
    final selected = path != null && !treeOnly;
    final format = _file?.format == PreviewFormat.markdown;
    final source = _file?.text == true && (!format || tab.source);
    final tiny =
        width < 350 || MediaQuery.textScalerOf(context).scale(t.uiSize) > 18;
    final label = tab.source ? '预览' : '查看源码';
    final extent = width < 310 ? 28.0 : 32.0;
    return Container(
      padding: EdgeInsets.symmetric(horizontal: _narrow ? 8 : 12),
      decoration: BoxDecoration(
        border: Border(bottom: BorderSide(color: t.border)),
      ),
      constraints: BoxConstraints(
        minHeight: MediaQuery.sizeOf(context).height < 490 ? 42 : 46,
      ),
      child: Row(
        children: [
          if (_narrow && selected)
            RwIconButton(
              icon: LucideIcons.chevronLeft,
              tooltip: '返回文件树',
              onPressed: back,
              size: 19,
              extent: extent,
            ),
          const SizedBox(width: 3),
          Expanded(
            child: Tooltip(
              message: title,
              child: Align(
                alignment: Alignment.centerLeft,
                heightFactor: 1,
                child: SelectionArea(
                  child: _PathViewport(
                    key: ValueKey(title),
                    child: Text.rich(
                      TextSpan(
                        children: [
                          if (selected && title.contains('/'))
                            TextSpan(
                              text: '${fileParent(title)}/',
                              style: TextStyle(
                                color: t.muted,
                                fontWeight: FontWeight.w400,
                              ),
                            ),
                          TextSpan(text: selected ? fileName(title) : title),
                        ],
                      ),
                      maxLines: 1,
                      textDirection: TextDirection.ltr,
                      style: TextStyle(
                        color: t.text,
                        fontSize: t.uiSize - 1,
                        fontWeight: FontWeight.w500,
                      ),
                    ),
                  ),
                ),
              ),
            ),
          ),
          if (selected) ...[
            if (format)
              tiny
                  ? RwIconButton(
                      icon: tab.source
                          ? LucideIcons.bookOpen
                          : LucideIcons.codeXml,
                      tooltip: label,
                      extent: extent,
                      onPressed: () => setState(() => tab.source = !tab.source),
                    )
                  : RwAction(
                      ripple: false,
                      onPressed: () => setState(() => tab.source = !tab.source),
                      child: Padding(
                        padding: const EdgeInsets.symmetric(
                          horizontal: 8,
                          vertical: 6,
                        ),
                        child: Text(
                          label,
                          style: TextStyle(
                            color: t.secondary,
                            fontSize: t.uiSize - 1,
                          ),
                        ),
                      ),
                    ),
            if (source && _file!.content.isNotEmpty)
              RwIconButton(
                icon: LucideIcons.wrapText,
                tooltip: '自动换行',
                onPressed: () => setState(() => tab.wrap = !_wrap),
                selected: _wrap,
                extent: extent,
              ),
            if (widget.onCopy != null) ...[
              Semantics(
                liveRegion: true,
                child: RwIconButton(
                  icon: _copyStatus.isEmpty
                      ? LucideIcons.copy
                      : _copyStatus == '已复制'
                      ? LucideIcons.check
                      : LucideIcons.triangleAlert,
                  tooltip: _copyStatus.isEmpty ? '复制相对路径' : _copyStatus,
                  onPressed: _copy,
                  extent: extent,
                  size: 15,
                ),
              ),
              SizedBox(width: _narrow ? 3 : 4),
            ],
            RwIconButton(
              icon: LucideIcons.refreshCw,
              tooltip: '重新读取文件',
              onPressed: _file != null || _error != null
                  ? () => setState(_select)
                  : null,
              extent: extent,
              size: 15,
            ),
            if (!_narrow)
              RwIconButton(
                icon: LucideIcons.files,
                tooltip: treeVisible ? '隐藏文件树' : '显示文件树',
                selected: treeVisible,
                onPressed: () => setState(() => _hidden = !_hidden),
              ),
          ],
        ],
      ),
    );
  }

  Widget _preview(BuildContext context, double panelWidth) {
    final t = context.rw, file = _file;
    if (path == null)
      return const _Notice(
        '打开文件',
        detail: '从工作区目录树中选择文件',
        icon: LucideIcons.files,
      );
    if (_error != null)
      return _Notice(
        _error!,
        retry: () => setState(_select),
        icon: _icon(path!),
      );
    if (file == null) return const _Notice('正在读取…');
    if (file.image != null)
      return _WorkspaceImage(
        key: ObjectKey(file),
        file: file,
        name: fileName(path!),
      );
    if (!file.text)
      return _Notice(
        file.format == PreviewFormat.large ? '文件过大，无法预览' : '此文件不支持预览',
        detail: fileSize(file.size),
        icon: _icon(path!),
      );
    if (file.content.isEmpty) return const _Notice('空文件');
    final rendered = _document != null && !tab.source;
    return PageStorage(
      bucket: tab.positions,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          if (file.truncated)
            Container(
              color: t.l1,
              padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 5),
              child: Text(
                '显示前 128 KiB，共 ${fileSize(file.size)}',
                style: TextStyle(fontSize: t.captionSize, color: t.secondary),
              ),
            ),
          Expanded(
            child: SelectionArea(
              key: ObjectKey(tab),
              child: rendered
                  ? _Markdown(
                      document: _document!,
                      onCopy: widget.onCopy,
                      panelWidth: panelWidth,
                    )
                  : _Source(file: file, wrap: _wrap, path: path!),
            ),
          ),
        ],
      ),
    );
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return LayoutBuilder(
      builder: (context, c) {
        _narrow = c.maxWidth < 530;
        final treeOnly = _narrow && (tab.picking || path == null);
        final treeVisible = treeOnly || !_narrow && (!_hidden || path == null);
        final treeWidth = _narrow
            ? c.maxWidth
            : (c.maxWidth * .34).clamp(218.0, 304.0);
        return Column(
          children: [
            _bar(context, treeOnly, treeVisible, c.maxWidth),
            if (tab.invalid)
              Semantics(
                liveRegion: true,
                child: Text('请使用工作区内的相对路径', style: TextStyle(color: t.warn)),
              ),
            Expanded(
              child: _Arrival(
                target: (tab.picking, _hidden, _narrow ? path : null),
                reverse: treeOnly,
                child: Row(
                  children: [
                    if (!treeOnly)
                      Expanded(
                        child: Focus(
                          focusNode: _previewFocus,
                          child: Semantics(
                            label: '文件预览',
                            container: true,
                            child: Stack(
                              fit: StackFit.expand,
                              children: [
                                _Arrival(
                                  target: (_narrow ? null : path, tab.source),
                                  quick: true,
                                  child: _preview(context, c.maxWidth),
                                ),
                                if (_narrow)
                                  Positioned(
                                    left: 0,
                                    width: 16,
                                    top: 0,
                                    bottom: 0,
                                    child: GestureDetector(
                                      behavior: HitTestBehavior.translucent,
                                      excludeFromSemantics: true,
                                      onHorizontalDragEnd: (e) {
                                        if ((e.primaryVelocity ?? 0) > 250)
                                          back();
                                      },
                                    ),
                                  ),
                              ],
                            ),
                          ),
                        ),
                      ),
                    Offstage(
                      offstage: !treeVisible,
                      child: ExcludeFocus(
                        excluding: !treeVisible,
                        child: Container(
                          width: treeWidth,
                          decoration: BoxDecoration(
                            border: _narrow
                                ? null
                                : Border(left: BorderSide(color: t.border)),
                          ),
                          child: _Tree(
                            key: _tree,
                            active: widget.active,
                            read: _readFile,
                            onDenied: widget.onDenied,
                            selected: path,
                            open: _open,
                            label: widget.data.label,
                          ),
                        ),
                      ),
                    ),
                  ],
                ),
              ),
            ),
          ],
        );
      },
    );
  }
}

class _WorkspaceImage extends StatefulWidget {
  const _WorkspaceImage({super.key, required this.file, required this.name});
  final FilePreview file;
  final String name;
  @override
  State<_WorkspaceImage> createState() => _WorkspaceImageState();
}

class _WorkspaceImageState extends State<_WorkspaceImage> {
  late final image = MemoryImage(widget.file.image!);
  @override
  void dispose() {
    image.evict();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Padding(
    padding: const EdgeInsets.all(16),
    child: Image(
      image: image,
      fit: BoxFit.contain,
      semanticLabel: widget.name,
      errorBuilder: (_, _, _) => const _Notice('此图片无法预览'),
    ),
  );
}

/// Keep the extension visible and the original text selectable. Only cover
/// the clipped leading edge while the path is resting at its end.
class _PathViewport extends StatefulWidget {
  const _PathViewport({required super.key, required this.child});
  final Widget child;
  @override
  State<_PathViewport> createState() => _PathViewportState();
}

class _PathViewportState extends State<_PathViewport> {
  bool _clipped = false;
  bool _measure(ScrollMetrics metrics) {
    final clipped = metrics.pixels <= 0 && metrics.maxScrollExtent > 0;
    if (clipped != _clipped) setState(() => _clipped = clipped);
    return false;
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return NotificationListener<ScrollMetricsNotification>(
      onNotification: (n) => _measure(n.metrics),
      child: NotificationListener<ScrollUpdateNotification>(
        onNotification: (n) => _measure(n.metrics),
        child: Stack(
          alignment: Alignment.centerLeft,
          children: [
            SingleChildScrollView(
              scrollDirection: Axis.horizontal,
              reverse: true,
              primary: false,
              child: widget.child,
            ),
            if (_clipped)
              Positioned(
                left: 0,
                child: IgnorePointer(
                  child: ExcludeSemantics(
                    child: SelectionContainer.disabled(
                      child: DecoratedBox(
                        decoration: BoxDecoration(
                          gradient: LinearGradient(
                            colors: [t.l0, t.l0, t.l0.withValues(alpha: 0)],
                            stops: const [0, .68, 1],
                          ),
                        ),
                        child: Padding(
                          padding: const EdgeInsets.only(right: 10),
                          child: Text(
                            '…',
                            style: TextStyle(
                              fontSize: t.uiSize - 1,
                              color: t.secondary,
                            ),
                          ),
                        ),
                      ),
                    ),
                  ),
                ),
              ),
          ],
        ),
      ),
    );
  }
}
