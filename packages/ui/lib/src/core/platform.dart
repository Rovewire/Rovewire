import 'dart:typed_data';
import 'package:flutter/widgets.dart';

/// A user-selected file. The client checks the batch size before consuming any
/// bytes. No path, URI grant or native file handle crosses into the UI.
class PickedFile {
  const PickedFile(this.name, this.size, this.read);
  final String name;
  final int size;
  final Future<Uint8List> Function() read;
}

typedef FilePicker = Future<List<PickedFile>> Function();
typedef SaveBytes = Future<void> Function(String name, Uint8List bytes);
typedef PlayMedia = Widget Function(String mime, Uint8List bytes);

class ClientPlatform {
  const ClientPlatform({
    this.chooseFiles,
    this.incomingFiles,
    this.saveBytes,
    this.openLink,
    this.playMedia,
    this.writeClipboard,
    this.requestExit,
  });
  final FilePicker? chooseFiles;
  final Stream<List<PickedFile>>? incomingFiles;
  final SaveBytes? saveBytes;
  final Future<void> Function(Uri url)? openLink;
  final PlayMedia? playMedia;
  final Future<void> Function(String text)? writeClipboard;
  final Future<void> Function()? requestExit;
}
