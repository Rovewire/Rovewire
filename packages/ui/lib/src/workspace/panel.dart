import 'dart:async';
import 'dart:math' as math;

import 'package:flutter/services.dart'
    show LogicalKeyboardKey, KeyDownEvent, KeyRepeatEvent, KeyEvent;
import '../core/channel.dart' show ClientFailure;
import '../core/json.dart';
import '../design/components.dart';
import '../timeline/changes.dart' show ChangeReader, ChangeDiff, ChangeFile;
import 'data.dart';
import 'files.dart';
import 'tree_model.dart';
import '../timeline/markdown.dart' show ReadingDocument, ReadingBlock;
import 'package:markdown/markdown.dart' as md;

part 'tabs.dart';
part 'motion.dart';
part 'tree.dart';
part 'preview.dart';
part 'document.dart';
part 'context.dart';
part 'changes.dart';

class WorkspacePanel extends StatelessWidget {
  const WorkspacePanel({
    super.key,
    required this.data,
    required this.onClose,
    required this.onAction,
    this.initialPath,
    this.summaryGroup,
    this.leading,
    this.initialTab = WorkspaceTab.files,
    this.expanded = false,
    this.onExpand,
    this.onRetry,
    this.onCopy,
    this.onLocate,
    this.onMedia,
  });
  final WorkspaceData data;

  /// Moving back to a docked summary must not first dismiss its floating card.
  final Object? summaryGroup;
  final Widget? leading;
  final VoidCallback onClose;
  final WorkspaceAction onAction;
  final String? initialPath;
  final WorkspaceTab initialTab;
  final bool expanded;
  final VoidCallback? onExpand;
  final FutureOr<void> Function()? onRetry;
  final Future<void> Function(String path)? onCopy;
  final ValueChanged<WorkspaceLocation>? onLocate;
  final ValueChanged<Json>? onMedia;

  @override
  Widget build(BuildContext context) =>
      _BoundPanel(key: ValueKey(data.scope), panel: this);
}

bool _revoked(Object error) =>
    error is ClientFailure &&
    (error.revoked ||
        const {'workspace_unavailable', 'changed'}.contains(error.code));

String _failure(Object error, {bool directory = false}) => switch (error) {
  ClientFailure(code: 'not_found') => directory ? '目录已移除' : '文件已移动或移除',
  ClientFailure(code: 'path_too_long') => '路径超过文件系统上限，请选择更靠近文件的目录',
  ClientFailure(code: 'preview_unavailable') => '此文件无法预览',
  ClientFailure(code: 'invalid_request') => '暂不支持此操作',
  ClientFailure(code: 'timeout') => '读取超时，请重试',
  ClientFailure(code: 'backpressure') => '读取繁忙，请稍后重试',
  ClientFailure(code: 'not_connected' || 'gateway_unavailable') =>
    '工作区已离线，请检查连接',
  ClientFailure(code: 'payload_too_large') => '文件过大，无法预览',
  ClientFailure(code: 'invalid_response') ||
  FormatException() => '返回的数据不完整，请重试',
  _ => directory ? '读取失败' : '暂时无法读取文件',
};

/// Preserve the transport envelope for changes. Never display free-form
/// error messages from the host, which can contain machine paths.
Future<Json> _read(WorkspaceAction send, String op, Json body) async {
  try {
    final reply = await send(op, body).timeout(const Duration(seconds: 25));
    if (reply['status'] == 'error') throw ClientFailure.response(reply, 400);
    return reply;
  } on TimeoutException {
    throw const ClientFailure('timeout');
  }
}

class _Notice extends StatelessWidget {
  const _Notice(this.message, {this.icon, this.detail = '', this.retry});
  final String message, detail;
  final IconData? icon;
  final VoidCallback? retry;
  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    return Center(
      child: RwScrollView(
        padding: const EdgeInsets.all(16),
        child: Semantics(
          liveRegion: true,
          child: Column(
            mainAxisSize: MainAxisSize.min,
            children: [
              if (icon != null)
                Padding(
                  padding: const EdgeInsets.only(bottom: 12),
                  child: Icon(icon, size: 32, color: t.muted),
                ),
              Text(
                message,
                textAlign: TextAlign.center,
                style: TextStyle(
                  color: t.text,
                  fontSize: t.uiSize,
                  fontWeight: FontWeight.w500,
                ),
              ),
              if (detail.isNotEmpty)
                Padding(
                  padding: const EdgeInsets.only(top: 6),
                  child: Text(
                    detail,
                    textAlign: TextAlign.center,
                    style: TextStyle(color: t.muted, fontSize: t.uiSize),
                  ),
                ),
              if (retry != null)
                Padding(
                  padding: const EdgeInsets.only(top: 10),
                  child: RwButton(label: '重试', compact: true, onPressed: retry),
                ),
            ],
          ),
        ),
      ),
    );
  }
}

Widget _unavailable(WorkspaceData data, VoidCallback? retry) => _Notice(
  data.online ? '工作区暂不可用，请检查目录或访问权限' : '工作区已离线，请检查连接',
  icon: data.online ? LucideIcons.folder : LucideIcons.wifiOff,
  retry: retry,
);

IconData _icon(String path) {
  final ext = path.split('.').last.toLowerCase();
  if (RegExp(r'^(jsonc?|jsonl|yaml|yml|toml)$').hasMatch(ext))
    return LucideIcons.braces;
  if (RegExp(
    r'^([cm]?[jt]sx?|py|rs|go|java|h|c|cpp|cs|sh|ps1|s?css|html?|vue|rb|php|dart)$',
  ).hasMatch(ext))
    return LucideIcons.codeXml;
  if (RegExp(r'^(png|jpe?g|gif|webp|avif|svg|ico|bmp)$').hasMatch(ext))
    return LucideIcons.fileImage;
  if (RegExp(r'^(mp4|mov|webm|mkv)$').hasMatch(ext))
    return LucideIcons.fileVideo;
  if (RegExp(r'^(wav|mp3|m4a|flac|ogg)$').hasMatch(ext))
    return LucideIcons.fileAudio;
  if (RegExp(r'^(md|mdx|mdown|markdown)$').hasMatch(ext))
    return LucideIcons.bookOpenText;
  return LucideIcons.file;
}

Widget _fileGlyph(IconData icon, Color color) =>
    icon == LucideIcons.bookOpenText
    ? CustomPaint(size: const Size.square(16), painter: _MarkdownGlyph(color))
    : Icon(icon, size: 16, color: color);

// The same 20-unit mark appears in the file tree and in the open tab.
class _MarkdownGlyph extends CustomPainter {
  const _MarkdownGlyph(this.color);
  final Color color;
  static final _mark = Path()
    ..moveTo(2.5, 15)
    ..lineTo(2.5, 5)
    ..lineTo(6.5, 11)
    ..lineTo(10.5, 5)
    ..lineTo(10.5, 15)
    ..moveTo(15.5, 5)
    ..lineTo(15.5, 15)
    ..moveTo(12.8, 12)
    ..lineTo(15.5, 15)
    ..lineTo(18.2, 12);
  @override
  void paint(Canvas canvas, Size size) {
    canvas.save();
    canvas.scale(size.width / 20, size.height / 20);
    canvas.drawPath(
      _mark,
      Paint()
        ..color = color
        ..style = PaintingStyle.stroke
        ..strokeCap = StrokeCap.round
        ..strokeJoin = StrokeJoin.round
        ..strokeWidth = 1.65,
    );
    canvas.restore();
  }

  @override
  bool shouldRepaint(_MarkdownGlyph oldDelegate) => oldDelegate.color != color;
}

class _BoundPanel extends StatefulWidget {
  const _BoundPanel({required super.key, required this.panel});
  final WorkspacePanel panel;
  @override
  State<_BoundPanel> createState() => _BoundPanelState();
}

class _BoundPanelState extends State<_BoundPanel> {
  WorkspacePanel get panel => widget.panel;
  final _tabs = <_Tab>[];
  late _Tab _active;
  bool _denied = false, _checking = false;
  ({String? seq, Json reply})? _verified;
  final _browser = GlobalKey<_BrowserState>();

  @override
  void initState() {
    super.initState();
    _initial();
  }

  @override
  void didUpdateWidget(_BoundPanel old) {
    super.didUpdateWidget(old);
    if (!_denied &&
        (old.panel.initialPath != panel.initialPath ||
            old.panel.initialTab != panel.initialTab))
      _initial();
  }

  void _initial() {
    final path = panel.initialPath;
    if (path != null && path.isNotEmpty) {
      _open(WorkspaceTab.files, path);
    } else {
      _open(panel.initialTab);
    }
  }

  void _open(WorkspaceTab kind, [String? path]) {
    final invalid = path != null && !validFilePath(path);
    if (invalid || !panel.data.canBrowse) path = null;
    final existing = _tabs
        .where((t) => t.kind == kind && t.path == path)
        .firstOrNull;
    final picker = _tabs.indexWhere(
      (t) => t.kind == WorkspaceTab.files && t.path == null,
    );
    final tab = existing ?? _Tab(kind, path);
    if (kind == WorkspaceTab.files && path != null && picker >= 0) {
      if (existing == null || _active == _tabs[picker]) {
        _tabs.removeAt(picker).dispose();
        if (existing == null) _tabs.insert(picker, tab);
      }
    }
    if (!_tabs.contains(tab)) _tabs.add(tab);
    tab.invalid = invalid;
    tab.picking = false;
    _activate(tab);
  }

  void _activate(_Tab next, {bool focus = false}) {
    _active = next;
    WidgetsBinding.instance.addPostFrameCallback((_) {
      if (!mounted || _denied || _active != next) return;
      final node = next.focus;
      if (node.context == null) return;
      if (focus) node.requestFocus();
      Scrollable.ensureVisible(
        node.context!,
        alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtEnd,
      );
      Scrollable.ensureVisible(
        node.context!,
        alignmentPolicy: ScrollPositionAlignmentPolicy.keepVisibleAtStart,
      );
    });
  }

  void _remove(_Tab tab) {
    final index = _tabs.indexOf(tab);
    if (index < 0) return;
    if (_tabs.length == 1) {
      panel.onClose();
      return;
    }
    setState(() {
      _tabs.removeAt(index).dispose();
      if (_active == tab)
        _activate(_tabs[math.min(index, _tabs.length - 1)], focus: true);
    });
  }

  Future<Json> _action(String op, Json body) async {
    if (!mounted || _denied) throw const ClientFailure('stale_binding');
    final verified = _verified;
    if (verified != null) {
      _verified = null;
      final matches = verified.seq == null
          ? op == 'workspace' && body['action'] == 'list' && body['path'] == ''
          : op == 'changes' &&
                body['action'] == 'summary' &&
                body['seq'] == verified.seq;
      if (matches) return verified.reply;
    }
    return panel.onAction(op, body);
  }

  bool get _canRecheck => _active.kind == WorkspaceTab.files
      ? panel.data.canBrowse
      : panel.data.canRead && panel.data.changes.isNotEmpty;

  // Do not restore old tabs, file names or diffs while access is uncertain.
  // Let the resumed view consume the verified first page exactly once.
  Future<void> _retry() async {
    if (_checking) return;
    setState(() => _checking = true);
    try {
      await panel.onRetry?.call();
      if (!mounted || !_denied || !_canRecheck) return;
      final kind = _active.kind;
      final seq = kind == WorkspaceTab.files
          ? null
          : panel.data.changes.first.seq;
      final reply = seq == null
          ? await _read(
              panel.onAction,
              'workspace',
              panel.data.request({'action': 'list', 'path': ''}),
            )
          : await _read(panel.onAction, 'changes', {
              'action': 'summary',
              'seq': seq,
            });
      if (!mounted || !_denied || !_canRecheck) return;
      if (seq == null) {
        DirectoryPage.decode(reply, parent: '');
      } else {
        if (panel.data.changes.first.seq != seq) return;
        checkedChange(reply, seq, summary: true);
      }
      setState(() {
        _verified = (seq: seq, reply: reply);
        _denied = false;
        _open(kind);
      });
    } catch (_) {
      // The unavailable state remains authoritative until a verified read.
    } finally {
      if (mounted) setState(() => _checking = false);
    }
  }

  void _revoke() {
    if (!mounted || _denied) return;
    setState(() {
      _denied = true;
      _clear();
    });
  }

  void _clear() {
    _verified = null;
    for (final tab in _tabs) {
      tab.dispose();
    }
    _tabs.clear();
  }

  @override
  void dispose() {
    _clear();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    final data = panel.data, t = context.rw;
    final files = _active.kind == WorkspaceTab.files;
    final available = !_denied && data.canRead && (!files || data.canBrowse);
    final fileTab = files
        ? _active
        : _tabs.where((tab) => tab.kind == WorkspaceTab.files).lastOrNull;
    final body = !available
        ? (_checking
              ? const _Notice('正在核对访问权限…')
              : _unavailable(
                  data,
                  panel.onRetry != null || _denied && _canRecheck
                      ? _retry
                      : null,
                ))
        : Stack(
            fit: StackFit.expand,
            children: [
              if (fileTab != null && data.canBrowse)
                Offstage(
                  offstage: !files,
                  child: ExcludeFocus(
                    excluding: !files,
                    child: TickerMode(
                      enabled: files,
                      child: _Browser(
                        key: _browser,
                        active: files,
                        data: data,
                        tab: fileTab,
                        onAction: _action,
                        onCopy: panel.onCopy,
                        onDenied: _revoke,
                        open: (path) =>
                            setState(() => _open(WorkspaceTab.files, path)),
                      ),
                    ),
                  ),
                ),
              if (_active.kind == WorkspaceTab.context)
                WorkspaceContext(
                  data: data,
                  onAction: _action,
                  onLocate: panel.onLocate,
                  onDenied: _revoke,
                  onMedia: panel.onMedia,
                ),
              if (_active.kind == WorkspaceTab.changes)
                WorkspaceChanges(
                  data: data,
                  onAction: _action,
                  onLocate: panel.onLocate,
                  onDenied: _revoke,
                ),
            ],
          );
    return DecoratedBox(
      decoration: BoxDecoration(
        color: t.l0,
        border: panel.expanded
            ? null
            : Border(left: BorderSide(color: t.border)),
      ),
      child: Padding(
        padding: EdgeInsets.only(left: panel.expanded ? 0 : 1),
        child: Focus(
          canRequestFocus: false,
          onKeyEvent: (_, event) {
            if (event is! KeyDownEvent ||
                event.logicalKey != LogicalKeyboardKey.escape)
              return KeyEventResult.ignored;
            if (!files || _browser.currentState?.back() != true)
              panel.onClose();
            return KeyEventResult.handled;
          },
          child: Column(
            children: [
              _Header(
                tabs: available ? _tabs : const [],
                active: _active,
                panel: panel,
                activate: (tab) => setState(() => _activate(tab, focus: true)),
                remove: _remove,
                open: (kind) => setState(() => _open(kind)),
              ),
              Expanded(
                child: available
                    ? _Arrival(target: _active.kind, child: body)
                    : body,
              ),
            ],
          ),
        ),
      ),
    );
  }
}
