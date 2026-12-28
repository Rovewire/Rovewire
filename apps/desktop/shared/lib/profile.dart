import 'dart:convert';
import 'dart:io';

import 'package:rovewire_ui/client.dart';

/// Local per-user records only. The launcher supplies the private working
/// directory. Keys are opaque record names and never interpreted as paths.
class DesktopProfile implements ClientStorage {
  DesktopProfile(Directory root) : _root = root.absolute;
  final Directory _root;
  static final _key = RegExp(r'^[a-z][a-z0-9-]{0,100}$');
  static const _limit = 16 * 1024 * 1024;

  Future<File> _file(String key) async {
    if (!_key.hasMatch(key)) throw const ClientFailure('storage');
    final dir = Directory.fromUri(_root.uri.resolve('workbench/'));
    if (await FileSystemEntity.type(dir.path, followLinks: false) ==
        FileSystemEntityType.notFound) {
      await dir.create();
    }
    if (await FileSystemEntity.type(dir.path, followLinks: false) !=
        FileSystemEntityType.directory) {
      throw const ClientFailure('storage');
    }
    final file = File.fromUri(dir.uri.resolve('rw-$key.json'));
    final kind = await FileSystemEntity.type(file.path, followLinks: false);
    if (kind != FileSystemEntityType.notFound &&
        kind != FileSystemEntityType.file) {
      throw const ClientFailure('storage');
    }
    return file;
  }

  @override
  Future<String?> read(String key) async {
    final file = await _file(key);
    if (!await file.exists()) return null;
    if (await file.length() > _limit) throw const ClientFailure('storage');
    return file.readAsString();
  }

  @override
  Future<void> write(String key, String? value) async {
    final file = await _file(key);
    if (value == null) {
      if (await file.exists()) await file.delete();
      return;
    }
    final bytes = utf8.encode(value);
    if (bytes.length > _limit) throw const ClientFailure('storage');
    final temp = File('${file.path}.${newRequestId()}.part');
    await temp.create(exclusive: true);
    try {
      await temp.writeAsBytes(bytes, flush: true);
      await temp.rename(file.path);
    } on Object {
      if (await temp.exists()) await temp.delete();
      rethrow;
    }
  }
}
