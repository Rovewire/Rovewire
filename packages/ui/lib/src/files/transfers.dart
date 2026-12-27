import 'dart:async';
import 'dart:collection';
import 'dart:convert';
import 'dart:typed_data' show BytesBuilder;
import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';
import '../core/channel.dart';
import '../core/json.dart';
import '../core/platform.dart';
import '../core/session.dart';
import '../composer/attachments.dart';

const _limit = 8 * 1024 * 1024;
final _digest = RegExp(r'^[0-9a-f]{64}$');

String displayName(Json meta) {
  final value =
      string(meta['name'], string(meta['filename'], string(meta['display'])))
          .split(RegExp(r'[/\\]'))
          .last
          .replaceAll(RegExp(r'[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]'), '')
          .trim();
  return value.isEmpty || value == '.' || value == '..' ? '附件' : value;
}

String imageMime(Uint8List bytes) {
  final header = String.fromCharCodes(bytes.take(12));
  if (header.startsWith('\x89PNG\r\n\x1a\n')) return 'image/png';
  if (header.startsWith('\xff\xd8\xff')) return 'image/jpeg';
  if (header.startsWith('GIF87a') || header.startsWith('GIF89a'))
    return 'image/gif';
  if (header.startsWith('RIFF') &&
      header.length == 12 &&
      header.endsWith('WEBP'))
    return 'image/webp';
  return '';
}

String _hash(Uint8List bytes) => sha256.convert(bytes).toString();
String _encode(Uint8List bytes) => base64Encode(bytes);

/// File metadata and any in-memory previews expire with the selected grant.
/// Raw bytes are never persisted to the session editor or request journal.
class Transfers extends ChangeNotifier {
  Transfers(this.sessions, this.platform) {
    sessions.addListener(_check);
  }
  final SessionController sessions;
  final ClientPlatform platform;
  final _items = LinkedHashMap<String, Json>();
  final _local = LinkedHashMap<String, Uint8List>();
  final _reading = <String, Future<Uint8List>>{};
  int _version = -1, _bytes = 0;
  Object? _scope;
  int? _uploading;
  bool _closed = false;
  bool get uploading => _uploading == sessions.selection;
  List<Json> get inbox =>
      _items.values.toList().reversed.toList(growable: false);

  void _check() {
    final version = sessions.selection;
    final view = sessions.current?.value;
    final scope = (
      view?['key'],
      view?['viewId'],
      view?['epoch'],
      view?['mode'],
    );
    if (version == _version &&
        _scope == scope &&
        sessions.online &&
        sessions.writable)
      return;
    _version = version;
    _scope = scope;
    if (_items.isNotEmpty || _reading.isNotEmpty) {
      _items.clear();
      _local.clear();
      _reading.clear();
      _bytes = 0;
      notifyListeners();
    }
  }

  void _require(int version, {bool write = false}) {
    if (_closed ||
        version != sessions.selection ||
        !sessions.online ||
        write &&
            (!sessions.writable ||
                sessions.current!.running ||
                sessions.busy)) {
      throw const ClientFailure('changed');
    }
  }

  void _validate(List<Json> items) {
    final v = sessions.current!.value;
    final policy = AttachmentPolicy.fromSnapshot(
      object(v['attachmentPolicy']),
      v['imageInputDisabled'] == true,
    );
    final error = policy.errorFor(
      items.map(ComposerAttachment.fromJson).toList(),
    );
    if (error != null)
      throw ClientFailure('attachment', details: {'reason': error});
  }

  void _remember(Json meta, Uint8List bytes) {
    final id = string(meta['resource_id']);
    _bytes -= _local.remove(id)?.length ?? 0;
    _items.remove(id);
    _items[id] = meta;
    _local[id] = bytes.asUnmodifiableView();
    _bytes += bytes.length;
    while (_local.length > 8 || _bytes > 2 * _limit) {
      _bytes -= _local.remove(_local.keys.first)!.length;
    }
    while (_items.length > 64) {
      final key = _items.keys.firstWhere(
        (id) => !sessions.attachments.any((m) => m['resource_id'] == id),
      );
      _items.remove(key);
    }
  }

  Future<List<Json>> pick([List<PickedFile>? incoming]) async {
    final version = sessions.selection;
    _require(version, write: true);
    if (uploading) throw const ClientFailure('session_busy');
    final view = sessions.current!;
    final picker = platform.chooseFiles;
    if (incoming == null && picker == null)
      throw const ClientFailure('unsupported_capability');
    _uploading = version;
    notifyListeners();
    try {
      final files = incoming ?? await picker!();
      if (files.isEmpty) return const [];
      void check() {
        _require(version, write: true);
        final active = sessions.current!;
        if (!view.sameView(active.value) ||
            view.value['head'] != active.value['head'] ||
            object(view.value['model'])['revision'] !=
                object(active.value['model'])['revision']) {
          throw const ClientFailure('stale_revision');
        }
      }

      check();
      final existing = sessions.attachments.map(ComposerAttachment.fromJson);
      final room =
          2 * _limit - existing.fold<int>(0, (sum, item) => sum + item.bytes);
      if (files.length + existing.length > 8 ||
          files.any((f) => f.size < 0 || f.size > _limit) ||
          files.fold<int>(0, (sum, item) => sum + item.size) > room) {
        throw const ClientFailure('payload_too_large');
      }
      final planned = <Json>[], content = <Uint8List>[];
      for (final file in files) {
        if (file.name.trim().isEmpty ||
            displayName({'name': file.name}) != file.name.trim())
          throw const ClientFailure('invalid_request');
        final bytes = await file.read();
        check();
        if (bytes.length != file.size)
          throw const ClientFailure('invalid_response');
        final image = imageMime(bytes);
        planned.add({
          'name': file.name,
          'bytes': file.size,
          'resource_id': newRequestId(),
          'kind': image.isEmpty ? 'file' : 'image',
          'media_type': image.isEmpty ? 'application/octet-stream' : image,
        });
        content.add(bytes);
      }
      _validate([...sessions.attachments, ...planned]);
      final accepted = <Json>[];
      for (var i = 0; i < planned.length; i++) {
        final expected = planned[i], bytes = content[i];
        final digest = bytes.length >= 131072
            ? await compute(_hash, bytes)
            : _hash(bytes);
        final data = bytes.length >= 262144
            ? await compute(_encode, bytes)
            : _encode(bytes);
        check();
        final meta = await sessions.api.call(
          ClientRequest(
            Endpoint.upload,
            body: {
              'name': expected['name'],
              'transfer_id': expected['resource_id'],
              'sha256': digest,
              'data': data,
            },
          ),
        );
        check();
        if (string(meta['resource_id']).isEmpty ||
            meta['sha256'] != digest ||
            int.tryParse('${meta['bytes']}') != bytes.length ||
            meta['kind'] != expected['kind'] ||
            meta['media_type'] != expected['media_type']) {
          throw const ClientFailure('invalid_response');
        }
        accepted.add(meta);
      }
      _validate([...sessions.attachments, ...accepted]);
      for (var i = 0; i < accepted.length; i++) {
        _remember(accepted[i], content[i]);
      }
      sessions.addAttachments(accepted);
      return accepted;
    } finally {
      if (_uploading == version) _uploading = null;
      if (!_closed) notifyListeners();
    }
  }

  Future<void> select(String key, String id, bool add) async {
    _require(sessions.selection, write: true);
    final meta = _items[id];
    if (key != sessions.current?.key || meta == null || uploading)
      throw const ClientFailure('changed');
    final index = sessions.attachments.indexWhere(
      (m) => m['resource_id'] == id,
    );
    if (!add) {
      if (index >= 0) sessions.removeAttachment(index);
    } else if (index < 0) {
      _validate([...sessions.attachments, meta]);
      sessions.addAttachments([meta]);
    }
  }

  Future<void> save(String id) async {
    final meta = _items[id], version = sessions.selection;
    _require(version);
    if (meta == null) throw const ClientFailure('not_found');
    final save = platform.saveBytes;
    if (save != null && _local[id] != null) {
      await save(displayName(meta), _local[id]!);
    } else {
      await sessions.api.call(
        ClientRequest(Endpoint.saveCopy, body: {'resource_id': id}),
      );
    }
  }

  Future<Uint8List> read(Json meta, {required int version}) async {
    _require(version);
    final id = string(meta['resourceId'], string(meta['resource_id']));
    final sizeField = meta['bytes'] ?? meta['size'];
    final size = int.tryParse('$sizeField');
    final known = _items[id];
    final digest = string(
      meta['sha256'],
      string(meta['digest'], string(known?['sha256'])),
    );
    if (id.isEmpty ||
        meta['resource_id'] != null && meta['resource_id'] != id ||
        meta['sha256'] != null && meta['sha256'] != digest ||
        meta['digest'] != null && meta['digest'] != digest ||
        meta['size'] != null && int.tryParse('${meta['size']}') != size ||
        !_digest.hasMatch(digest) ||
        meta['restricted'] == true ||
        meta['unavailable'] == true ||
        meta['availability'] != null && meta['availability'] != 'available' ||
        sizeField != null && (size == null || size < 0 || size > _limit)) {
      throw const ClientFailure('grant_denied');
    }
    if (known != null) {
      final kind = string(meta['type'], string(meta['kind']));
      if (kind != known['kind'] ||
          meta['kind'] != null && meta['kind'] != kind ||
          known['sha256'] != digest ||
          (size != null && int.tryParse('${known['bytes']}') != size) ||
          known['restricted'] == true ||
          known['unavailable'] == true ||
          known['availability'] != null &&
              known['availability'] != 'available' ||
          const ['media_type', 'mediaType', 'mime'].any(
            (field) =>
                meta[field] != null && meta[field] != known['media_type'],
          )) {
        throw const ClientFailure('grant_denied');
      }
    }
    if (meta.containsKey('resourceId') &&
        (meta['availability'] != 'available' ||
            !sessions.current!.supports('resource.read'))) {
      throw const ClientFailure('grant_denied');
    }
    final local = _local[id];
    if (local != null && known != null) {
      if (int.tryParse('${known['bytes']}') != local.length)
        throw const ClientFailure('invalid_response');
      return local;
    }
    if (!sessions.current!.supports('resource.read') ||
        meta['availability'] != 'available') {
      throw const ClientFailure('grant_denied');
    }
    final expected = size ?? int.tryParse('${known?['bytes']}');
    final key = identity([id, digest, '$expected']);
    final existing = _reading[key];
    if (existing != null) return existing;
    if (_reading.length >= 2) throw const ClientFailure('backpressure');
    final result = _fetch(version, id, digest, expected);
    _reading[key] = result;
    try {
      return await result;
    } finally {
      if (identical(_reading[key], result)) _reading.remove(key);
    }
  }

  String nameFor(Json item, int version) {
    if (version != sessions.selection || !sessions.online) return '附件';
    final id = string(item['resourceId'], string(item['resource_id']));
    final known = _items[id];
    return known == null ||
            item['availability'] != 'available' ||
            item['restricted'] == true ||
            item['unavailable'] == true
        ? displayName(item)
        : displayName(known);
  }

  Future<Uint8List> _fetch(
    int version,
    String id,
    String digest,
    int? expected,
  ) async {
    final view = sessions.current!;
    final parts = BytesBuilder(copy: false);
    const invalid = ClientFailure('invalid_response');
    final limit = expected ?? _limit;
    for (;;) {
      _require(version);
      final offset = parts.length;
      final max = (limit - offset).clamp(1, 262144);
      final data = await sessions.api
          .resource(view.key, view.target.sessionId, 'resource.read', {
            'resource_id': id,
            'offset': '$offset',
            'max_bytes': max,
            'expected_sha256': digest,
          });
      _require(version);
      if (!view.sameView(sessions.current!.value) ||
          !sessions.current!.supports('resource.read'))
        throw const ClientFailure('changed');
      final encoded = string(data['data']);
      if (data['offset'] != '$offset' ||
          data['sha256'] != digest ||
          data['eof'] is! bool ||
          data['data'] is! String ||
          encoded.length > 4 * ((max + 2) ~/ 3))
        throw invalid;
      Uint8List bytes;
      try {
        bytes = base64Decode(encoded);
      } on FormatException {
        throw invalid;
      }
      parts.add(bytes);
      if (bytes.length > max ||
          parts.length > limit ||
          data['next_offset'] != '${parts.length}')
        throw invalid;
      if (data['eof'] == true) break;
      if (bytes.isEmpty || parts.length >= limit) throw invalid;
    }
    final result = parts.takeBytes();
    if (expected != null && expected != result.length) throw invalid;
    final actual = result.length >= 131072
        ? await compute(_hash, result)
        : _hash(result);
    _require(version);
    if (actual != digest) throw invalid;
    return result;
  }

  @override
  void dispose() {
    _closed = true;
    sessions.removeListener(_check);
    _items.clear();
    _local.clear();
    _reading.clear();
    super.dispose();
  }
}
