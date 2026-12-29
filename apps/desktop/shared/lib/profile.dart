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

  // A desktop profile has one writer for the lifetime of its launcher.
  // Remember only absent journal files for recent sessions, never their
  // contents. A restart must read the disk again to recover pending writes.
  final _missing = <String>{};
  int _revision = 0;

  Future<(File, bool)> _file(String key) async {
    if (!_key.hasMatch(key)) throw const ClientFailure('storage');
    final dir = Directory.fromUri(_root.uri.resolve('workbench/'));
    var dirType = await FileSystemEntity.type(dir.path, followLinks: false);
    if (dirType == FileSystemEntityType.notFound) {
      await dir.create();
      dirType = await FileSystemEntity.type(dir.path, followLinks: false);
    }
    if (dirType != FileSystemEntityType.directory) {
      throw const ClientFailure('storage');
    }
    final file = File.fromUri(dir.uri.resolve('rw-$key.json'));
    final kind = await FileSystemEntity.type(file.path, followLinks: false);
    if (kind != FileSystemEntityType.notFound &&
        kind != FileSystemEntityType.file) {
      throw const ClientFailure('storage');
    }
    return (file, kind == FileSystemEntityType.file);
  }

  @override
  Future<String?> read(String key) async {
    if (_missing.contains(key)) return null;
    final version = _revision;
    final (file, exists) = await _file(key);
    if (!exists) {
      if (version == _revision &&
          (key.startsWith('pending-') || key.startsWith('outgoing-'))) {
        _missing.add(key);
        if (_missing.length > 32) _missing.remove(_missing.first);
      }
      return null;
    }
    if (await file.length() > _limit) throw const ClientFailure('storage');
    return file.readAsString();
  }

  @override
  Future<void> write(String key, String? value) async {
    _missing.remove(key);
    _revision++;
    try {
      await _write(key, value);
    } finally {
      // A read started during the replace may have seen the old file.
      _revision++;
      _missing.remove(key);
    }
  }

  Future<void> _write(String key, String? value) async {
    final (file, exists) = await _file(key);
    if (value == null) {
      if (exists) await file.delete();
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
