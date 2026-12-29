import 'dart:convert';
import 'dart:math' as math;
import 'dart:typed_data';
import '../core/channel.dart';
import '../core/json.dart';
import '../design/components.dart';
import '../design/overlay.dart';
import 'transfers.dart';

Future<void> showFile(
  BuildContext context,
  Transfers files,
  Json item,
  int version,
) async {
  final data = files.read(item, version: version);
  // Attach an error listener before a modal route's first layout.
  final checked = data.then<(Uint8List?, String?)>(
    (bytes) => (bytes, null),
    onError: (Object error) =>
        (null, error is ClientFailure ? error.message : '附件暂不可用。'),
  );
  await showSheet<void>(
    context,
    title: files.nameFor(item, version),
    width: 820,
    builder: (ctx) => ListenableBuilder(
      listenable: files.sessions,
      builder: (ctx, _) {
        if (version != files.sessions.selection || !files.sessions.online)
          return const Text('会话已切换，请重新打开附件。');
        return FutureBuilder(
          future: checked,
          builder: (ctx, snapshot) {
            final result = snapshot.data;
            if (result == null) return const Text('正在读取附件…');
            if (result.$1 == null) return Text(result.$2!);
            return _Preview(
              files: files,
              name: files.nameFor(item, version),
              content: result.$1!,
              version: version,
            );
          },
        );
      },
    ),
  );
}

const _types = {
  'mp4': 'video/mp4',
  'm4v': 'video/mp4',
  'webm': 'video/webm',
  'ogv': 'video/ogg',
  'mov': 'video/quicktime',
  'mp3': 'audio/mpeg',
  'wav': 'audio/wav',
  'ogg': 'audio/ogg',
  'opus': 'audio/ogg',
  'flac': 'audio/flac',
  'm4a': 'audio/mp4',
  'aac': 'audio/aac',
};
const _text = {
  'txt',
  'md',
  'json',
  'csv',
  'log',
  'ts',
  'js',
  'css',
  'py',
  'toml',
  'yml',
  'yaml',
  'dart',
  'rs',
};

class _Preview extends StatefulWidget {
  const _Preview({
    required this.name,
    required this.content,
    required this.files,
    required this.version,
  });
  final String name;
  final Uint8List content;
  final Transfers files;
  final int version;
  @override
  State<_Preview> createState() => _PreviewState();
}

class _PreviewState extends State<_Preview> {
  bool _saving = false;
  String? _error;
  late final _type = widget.name.split('.').last.toLowerCase();
  late final _image = imageMime(widget.content).isNotEmpty;
  late final _textPreview = utf8.decode(
    widget.content.sublist(0, math.min(widget.content.length, 65536)),
    allowMalformed: true,
  );
  Future<void> _save() async {
    if (_saving ||
        widget.version != widget.files.sessions.selection ||
        !widget.files.sessions.online)
      return;
    setState(() {
      _error = null;
      _saving = true;
    });
    try {
      await widget.files.platform.saveBytes!(widget.name, widget.content);
    } catch (_) {
      if (mounted) setState(() => _error = '保存失败，请检查目标目录的权限和剩余空间。');
    } finally {
      if (mounted) setState(() => _saving = false);
    }
  }

  @override
  Widget build(BuildContext context) {
    final t = context.rw;
    final player = widget.files.platform.playMedia, mime = _types[_type];
    final height = math.min(540.0, MediaQuery.sizeOf(context).height * .6);
    return Column(
      crossAxisAlignment: CrossAxisAlignment.stretch,
      mainAxisSize: MainAxisSize.min,
      children: [
        if (_image)
          ConstrainedBox(
            constraints: BoxConstraints(maxHeight: height),
            child: InteractiveViewer(
              child: Image.memory(
                widget.content,
                semanticLabel: widget.name,
                fit: BoxFit.contain,
                cacheWidth: math.min(
                  1800,
                  (MediaQuery.devicePixelRatioOf(context) * 820).round(),
                ),
                errorBuilder: (_, __, ___) => const Text('无法解码图片。'),
              ),
            ),
          )
        else if (mime != null && player != null)
          SizedBox(
            height: mime.startsWith('audio/') ? 60 : height,
            child: player(mime, widget.content),
          )
        else if (_text.contains(_type)) ...[
          SelectableText(
            _textPreview,
            style: TextStyle(
              fontFamily: t.mono,
              fontFamilyFallback: RwTokens.fallback,
              fontSize: t.uiSize,
            ),
          ),
          if (widget.content.length > 65536) const Text('仅预览前 64 KiB。'),
        ] else
          const Text('此文件暂不支持预览。'),
        const SizedBox(height: 12),
        if (_error != null) Text(_error!, style: TextStyle(color: t.danger)),
        Row(
          children: [
            Expanded(
              child: Text(
                '${widget.content.length} B',
                style: TextStyle(color: t.secondary),
              ),
            ),
            if (widget.files.platform.saveBytes != null)
              RwButton(
                label: '另存为',
                icon: LucideIcons.download,
                onPressed: _saving ? null : _save,
              ),
          ],
        ),
      ],
    );
  }
}
