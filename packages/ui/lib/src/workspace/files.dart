import 'dart:convert';
import 'dart:typed_data';

import '../core/channel.dart' show ClientFailure;
import '../core/json.dart';

final _invalid = RegExp(
  r'[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029\ufffd<>:"\\|?*]',
  unicode: true,
);
final _device = RegExp(
  r'^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)',
  caseSensitive: false,
);

/// Only protocol-relative paths are accepted. The service alone resolves
/// roots, filters private names and verifies grants on every read.
bool validFilePath(String path) {
  // The service applies its own filesystem's byte limit. A remote
  // Windows volume can legitimately have 255 UTF-16 units per component.
  if (path.isEmpty || path.length > 32760 || _invalid.hasMatch(path)) {
    return false;
  }
  final parts = path.split('/');
  return parts.length <= 128 &&
      parts.every(
        (name) =>
            name.isNotEmpty &&
            !name.endsWith(' ') &&
            !name.endsWith('.') &&
            !_device.hasMatch(name) &&
            name.length <= 255,
      );
}

String? queryError(String query) {
  if (query.length > 256) return '筛选内容不能超过 256 个字符';
  if (RegExp(r'^(?:/|[a-zA-Z]:)').hasMatch(query)) return '请使用工作区内的相对路径';
  if (query.split('/').contains('..')) return '路径不能包含上级目录 ..';
  if (_invalid.hasMatch(query)) return '请去掉不支持的路径字符';
  return null;
}

String fileName(String path) => path.substring(path.lastIndexOf('/') + 1);
String fileParent(String path) =>
    path.contains('/') ? path.substring(0, path.lastIndexOf('/')) : '';
String fileSize(int size) => size < 1024
    ? '$size B'
    : size < 1048576
    ? '${(size / 1024).toStringAsFixed(1)} KiB'
    : '${(size / 1048576).toStringAsFixed(1)} MiB';

typedef DirectoryEntry = ({String path, bool directory});

class DirectoryPage {
  DirectoryPage._(this.entries, this.next, this.partial);
  final List<DirectoryEntry> entries;
  final String next;
  final bool partial;

  factory DirectoryPage.decode(
    Json response, {
    required String parent,
    bool search = false,
  }) {
    final raw = response['entries'];
    if (response['restricted'] == true ||
        response['unavailable'] == true ||
        response['availability'] != null &&
            response['availability'] != 'available') {
      throw const ClientFailure('grant_denied');
    }
    if (raw is! List || raw.length > 100)
      throw const ClientFailure('invalid_response');
    final entries = <DirectoryEntry>[];
    var partial = response['partial'] == true;
    for (final value in raw) {
      final row = object(value), path = string(row['path']);
      if (!validFilePath(path) ||
          !search && fileParent(path) != parent ||
          !const {'directory', 'file'}.contains(row['kind']) ||
          row['restricted'] == true ||
          row['unavailable'] == true ||
          row['availability'] != null && row['availability'] != 'available') {
        partial = true;
        continue;
      }
      entries.add((path: path, directory: row['kind'] == 'directory'));
    }
    final token = string(response['next']);
    // A cursor is opaque. Do not derive page offsets from it.
    final next = !search && token.length <= 256 && !_invalid.hasMatch(token)
        ? token
        : '';
    return DirectoryPage._(entries, next, partial || token != next);
  }
}

enum PreviewFormat { source, markdown, image, large, binary }

class FilePreview {
  const FilePreview._(
    this.format,
    this.size, {
    this.content = '',
    this.truncated = false,
    this.image,
  });
  final PreviewFormat format;
  final int size;
  final bool truncated;
  final String content;
  final Uint8List? image;
  bool get text =>
      format == PreviewFormat.source || format == PreviewFormat.markdown;

  static const _fileLimit = 2 * 1024 * 1024, _textLimit = 128 * 1024;
  factory FilePreview.decode(String path, Json response) {
    final size = integer(response['size'], -1);
    if (!validFilePath(path) ||
        response['path'] != path ||
        size < 0 ||
        size > 9007199254740991) {
      throw const ClientFailure('invalid_response');
    }
    if (response['restricted'] == true ||
        response['unavailable'] == true ||
        response['availability'] != null &&
            response['availability'] != 'available') {
      throw const ClientFailure('preview_unavailable');
    }
    final kind = response['kind'];
    if (kind == 'large' || size > _fileLimit)
      return FilePreview._(PreviewFormat.large, size);
    if (kind == 'binary') return FilePreview._(PreviewFormat.binary, size);
    final raw = response['content'];
    if (raw is! String) throw const ClientFailure('invalid_response');
    if (kind == 'image') {
      final mime = string(response['mime']);
      if (!const {'image/png', 'image/jpeg', 'image/webp'}.contains(mime) ||
          raw.length != ((size + 2) ~/ 3) * 4 ||
          size < 12)
        throw const ClientFailure('preview_unavailable');
      final bytes = base64Decode(raw);
      if (bytes.length != size || !_matchesImage(bytes, mime))
        throw const ClientFailure('invalid_response');
      return FilePreview._(PreviewFormat.image, size, image: bytes);
    }
    if (kind != 'text' ||
        raw.length > _textLimit ||
        utf8.encode(raw).length > (size < _textLimit ? size : _textLimit) ||
        RegExp(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]').hasMatch(raw)) {
      throw const ClientFailure('preview_unavailable');
    }
    final truncated = response['truncated'] == true || size > _textLimit;
    final text = raw.replaceAll(RegExp(r'\r\n?'), '\n');
    final markdown =
        !truncated &&
        raw.length <= 49152 &&
        RegExp(
          r'\.(?:md|markdown|mdown)$',
          caseSensitive: false,
        ).hasMatch(path) &&
        '\n'.allMatches(text).take(1200).length < 1200;
    return FilePreview._(
      markdown ? PreviewFormat.markdown : PreviewFormat.source,
      size,
      content: text,
      truncated: truncated,
    );
  }
}

// The service validates static image structure and pixel budgets. Also check
// the MIME against the actual bytes before handing them to a platform decoder.
bool _matchesImage(Uint8List bytes, String type) {
  final b = ByteData.sublistView(bytes);
  return switch (type) {
    'image/png' =>
      bytes.length >= 24 &&
          b.getUint32(0) == 0x89504e47 &&
          b.getUint32(4) == 0x0d0a1a0a &&
          b.getUint32(12) == 0x49484452 &&
          b.getUint32(16) > 0 &&
          b.getUint32(20) > 0 &&
          b.getUint32(16) <= 8192 &&
          b.getUint32(20) <= 8192 &&
          b.getUint32(16) * b.getUint32(20) <= 16000000,
    'image/jpeg' =>
      b.getUint16(0) == 0xffd8 && b.getUint16(bytes.length - 2) == 0xffd9,
    'image/webp' =>
      b.getUint32(0) == 0x52494646 &&
          b.getUint32(8) == 0x57454250 &&
          b.getUint32(4, Endian.little) + 8 == bytes.length,
    _ => false,
  };
}
