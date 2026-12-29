import 'dart:async';
import 'dart:convert';
import 'package:crypto/crypto.dart';
import 'package:flutter/foundation.dart';

import 'channel.dart';
import 'json.dart';

/// One store per application profile. Platform code chooses the location.
/// Null removes an entry; an incomplete write must leave the prior entry intact.
abstract interface class ClientStorage {
  Future<String?> read(String key);
  Future<void> write(String key, String? value);
}

String recordKey(String namespace, String scope) =>
    '$namespace-${sha256.convert(utf8.encode(scope))}';

class LocalRecords {
  LocalRecords(this.store);
  final ClientStorage store;
  final _serial = <String, Future<void>>{};
  bool _closed = false;
  final warning = ValueNotifier<String?>(null);

  Future<Json> read(String key) async {
    await _serial[key];
    try {
      final raw = await store.read(key);
      if (raw == null) return const {};
      final decoded = jsonDecode(raw);
      if (decoded is! Json) throw const FormatException();
      return decoded;
    } catch (_) {
      if (!_closed) warning.value = '本机保存的内容无法读取。请检查存储后重试。';
      throw const ClientFailure('storage');
    }
  }

  /// Per-record serialization prevents a slow previous save from undoing
  /// an explicit clear. Unrelated editors never wait for one another.
  Future<void> save(String key, Json? value) {
    final body = value == null ? null : jsonEncode(value);
    final result = (_serial[key] ?? Future<void>.value()).then((_) async {
      try {
        await store.write(key, body);
      } catch (_) {
        if (!_closed) warning.value = '本机保存失败，当前内容仍在窗口内。';
        throw const ClientFailure('storage');
      }
    });
    final done = result.catchError((Object e) {});
    _serial[key] = done;
    unawaited(
      done.whenComplete(() {
        if (_serial[key] == done) _serial.remove(key);
      }),
    );
    return result;
  }

  Future<void> flush() async {
    while (_serial.isNotEmpty) {
      await Future.wait(_serial.values.toList());
    }
  }

  void dispose() {
    _closed = true;
    warning.dispose();
  }
}

class ClientPreferences extends ValueNotifier<Json> {
  ClientPreferences(this.records) : super(const {});
  final LocalRecords records;
  static const slot = 'preferences-v1';
  Future<void> load() async {
    try {
      value = await records.read(slot);
    } on ClientFailure {
      value = const {};
    }
  }

  Future<void> _writes = Future.value();
  Future<void> update(Json change) {
    final next = _writes.then((_) async {
      final proposed = {...value, ...change};
      await records.save(slot, proposed);
      value = proposed;
    });
    _writes = next.catchError((Object e) {});
    return next;
  }

  double get zoom {
    final scale = value['zoom'];
    return scale is num && scale.isFinite ? scale.clamp(.8, 1.5).toDouble() : 1;
  }

  String get mode => string(value['mode'], 'system');
  Json get appearance => object(value['appearance']);
}
