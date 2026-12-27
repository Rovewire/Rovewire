import 'dart:async';
import 'dart:js_interop';

import 'package:flutter/widgets.dart';
import 'package:flutter/services.dart';
import 'package:rovewire_ui/client.dart';
import 'package:web/web.dart' as web;

/// With browser accessibility enabled a second click in the editor may hit
/// its transparent semantics layer. The browser then blurs the textarea
/// before Flutter finishes moving the caret. Cancel only that default blur.
/// Pointer events, text selection, keyboard events and IME stay with Flutter.
void preserveEditorFocus() {
  web.window.addEventListener(
    'mousedown',
    ((web.MouseEvent event) {
      if (event.button != 0 || event.defaultPrevented) return;
      final editor = web.document.activeElement;
      if (editor == null || editor.localName != 'textarea') return;
      final node = event.target;
      if (node == null || !node.isA<web.Element>()) return;
      final layer = node as web.Element;
      if (layer.localName != 'flt-semantics' || layer.hasAttribute('role'))
        return;
      final view = editor.closest('flutter-view');
      if (view == null || view != layer.closest('flutter-view')) return;
      final rect = editor.getBoundingClientRect();
      if (event.clientX >= rect.left &&
          event.clientX < rect.right &&
          event.clientY >= rect.top &&
          event.clientY < rect.bottom) {
        event.preventDefault();
      }
    }).toJS,
    true.toJS,
  );
}

List<PickedFile> _selected(web.FileList? files) {
  final selected = <PickedFile>[];
  if (files == null) return selected;
  for (var i = 0; i < files.length; i++) {
    final file = files.item(i);
    if (file != null) {
      selected.add(
        PickedFile(
          file.name,
          file.size,
          () async => (await file.arrayBuffer().toDart).toDart.asUint8List(),
        ),
      );
    }
  }
  return selected;
}

Future<List<PickedFile>> _choose() async {
  final result = Completer<List<PickedFile>>();
  final input = web.HTMLInputElement()
    ..type = 'file'
    ..multiple = true;
  void done(List<PickedFile> files) {
    if (!result.isCompleted) result.complete(files);
  }

  input.addEventListener(
    'change',
    ((web.Event _) => done(_selected(input.files))).toJS,
  );
  input.addEventListener('cancel', ((web.Event _) => done([])).toJS);
  input.click();
  return result.future;
}

Stream<List<PickedFile>> _incoming() {
  late final StreamController<List<PickedFile>> stream;
  final drop = ((web.DragEvent event) {
    final items = _selected(event.dataTransfer?.files);
    if (items.isEmpty) return;
    event.preventDefault();
    stream.add(items);
  }).toJS;
  final over = ((web.DragEvent event) {
    if (event.dataTransfer?.types.toDart.any((v) => v.toDart == 'Files') ==
        true) {
      event.preventDefault();
    }
  }).toJS;
  final paste = ((web.ClipboardEvent event) {
    final items = _selected(event.clipboardData?.files);
    if (items.isEmpty) return;
    event.preventDefault();
    stream.add(items);
  }).toJS;
  stream = StreamController<List<PickedFile>>(
    onListen: () {
      web.document.addEventListener('drop', drop);
      web.document.addEventListener('dragover', over);
      web.document.addEventListener('paste', paste);
    },
    onCancel: () {
      web.document.removeEventListener('drop', drop);
      web.document.removeEventListener('dragover', over);
      web.document.removeEventListener('paste', paste);
    },
  );
  return stream.stream;
}

String _blob(String mime, Uint8List bytes) => web.URL.createObjectURL(
  web.Blob([bytes.toJS].toJS, web.BlobPropertyBag(type: mime)),
);

Future<void> _save(String name, Uint8List bytes) async {
  final url = _blob('application/octet-stream', bytes);
  final link = web.HTMLAnchorElement()
    ..href = url
    ..download = name
    ..rel = 'noopener noreferrer';
  link.click();
  // Let the browser consume the object URL before revoking it.
  web.window.requestAnimationFrame(
    ((num _) => web.URL.revokeObjectURL(url)).toJS,
  );
}

Future<void> _external(Uri uri) async {
  if (!const {'http', 'https'}.contains(uri.scheme) ||
      uri.host.isEmpty ||
      uri.userInfo.isNotEmpty) {
    throw const ClientFailure('invalid_request');
  }
  web.window.open(uri.toString(), '_blank', 'noopener,noreferrer');
}

class _Player extends StatefulWidget {
  const _Player(this.mime, this.bytes);
  final String mime;
  final Uint8List bytes;
  @override
  State<_Player> createState() => _PlayerState();
}

class _PlayerState extends State<_Player> {
  late final _url = _blob(widget.mime, widget.bytes);
  web.HTMLMediaElement? _player;
  @override
  Widget build(BuildContext context) => HtmlElementView.fromTagName(
    tagName: widget.mime.startsWith('video/') ? 'video' : 'audio',
    onElementCreated: (raw) {
      if (!mounted) return;
      final media = _player = raw as web.HTMLMediaElement;
      media
        ..controls = true
        ..preload = 'metadata'
        ..src = _url;
      media.style
        ..width = '100%'
        ..height = '100%';
    },
  );
  @override
  void dispose() {
    _player?.pause();
    _player?.removeAttribute('src');
    if (_player != null) web.URL.revokeObjectURL(_url);
    super.dispose();
  }
}

ClientPlatform browserPlatform() => ClientPlatform(
  chooseFiles: _choose,
  incomingFiles: _incoming(),
  saveBytes: _save,
  openLink: _external,
  writeClipboard: (text) => Clipboard.setData(ClipboardData(text: text)),
  playMedia: (mime, bytes) =>
      KeyedSubtree(key: ObjectKey(bytes), child: _Player(mime, bytes)),
);
