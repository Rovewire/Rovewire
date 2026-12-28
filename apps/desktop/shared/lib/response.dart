import 'dart:async';
import 'dart:convert';
import 'dart:typed_data' show BytesBuilder;
import 'package:flutter/foundation.dart';
import 'package:rovewire_ui/client.dart';

// One length-delimited reply or a live event stream on each private pipe.
// Validate framing before exposing business data, including a peer that
// stopped halfway through a write. The host supplies and consumes the proof.
const maxBody = 32 * 1024 * 1024;
const _maxHeader = 8192;
const _maxEvent = 2 * 1024 * 1024;
const _backgroundThreshold = 96 * 1024;

Uint8List _encode(Json body) => utf8.encode(jsonEncode(body));
Json _decode(Uint8List bytes) {
  final value = jsonDecode(utf8.decode(bytes));
  if (value is! Json) throw const FormatException();
  return value;
}

Future<Uint8List> requestBytes(ClientRequest? request, String client) async {
  final read = request?.isRead ?? true;
  final location = request?.location ?? '/api/events';
  if (location.contains(RegExp(r'[^!-~]')) || location.length > 7500) {
    throw const ClientFailure('invalid_request');
  }
  final content = read
      ? null
      : request!.endpoint == Endpoint.upload
      ? await compute(_encode, request.body)
      : _encode(request.body);
  if (content != null && content.length > 12 * 1024 * 1024) {
    throw const ClientFailure('payload_too_large');
  }
  final head = [
    '${read ? 'GET' : 'POST'} $location HTTP/1.0',
    'Host: workbench.invalid',
    'Connection: close',
    if (request != null) 'X-Rovewire-Client: $client',
    if (content != null) ...[
      'Content-Type: application/json',
      'Content-Length: ${content.length}',
    ],
    '',
    '',
  ].join('\r\n');
  final prefix = ascii.encode(head);
  if (content == null) return prefix;
  return Uint8List(prefix.length + content.length)
    ..setAll(0, prefix)
    ..setAll(prefix.length, content);
}

class ReplyReader {
  ReplyReader(this._next);
  final Future<Uint8List> Function() _next;
  late final int _status;
  late final Map<String, String> _fields;

  Future<Uint8List> _header(Uint8List first) async {
    final head = BytesBuilder(copy: false);
    var chunk = first;
    var state = 0;
    const boundary = [13, 10, 13, 10];
    while (chunk.isNotEmpty) {
      for (int i = 0; i < chunk.length; i++) {
        if (head.length + i >= _maxHeader) throw const FormatException();
        if (chunk[i] == boundary[state]) {
          state++;
        } else {
          state = chunk[i] == 13 ? 1 : 0;
        }
        if (state == boundary.length) {
          head.add(Uint8List.sublistView(chunk, 0, i + 1));
          final lines = ascii
              .decode(head.takeBytes())
              .trimRight()
              .split('\r\n');
          final match = RegExp(
            r'^HTTP/1\.[01] (\d{3}) ',
          ).firstMatch(lines.first);
          if (match == null) throw const FormatException();
          _status = int.parse(match[1]!);
          _fields = {};
          for (final line in lines.skip(1)) {
            final at = line.indexOf(':');
            if (at <= 0) throw const FormatException();
            final key = line.substring(0, at).toLowerCase();
            if (_fields.containsKey(key) || key == 'transfer-encoding')
              throw const FormatException();
            _fields[key] = line.substring(at + 1).trim();
          }
          return Uint8List.sublistView(chunk, i + 1);
        }
      }
      head.add(chunk);
      chunk = await _next();
    }
    throw const FormatException();
  }

  Future<Json> json(Uint8List first) async {
    final prefix = await _header(first);
    if (_status == 403 && !_fields.containsKey('content-length')) {
      throw const ClientFailure('session_required');
    }
    final size = int.tryParse(_fields['content-length'] ?? '') ?? -1;
    if (size <= 0 ||
        size > maxBody ||
        _fields['content-type']?.split(';').first != 'application/json') {
      throw const FormatException();
    }
    final bytes = BytesBuilder(copy: false)..add(prefix);
    while (bytes.length <= size) {
      final chunk = await _next();
      if (chunk.isEmpty) break;
      bytes.add(chunk);
    }
    if (bytes.length != size) throw const FormatException();
    final data = size < _backgroundThreshold
        ? _decode(bytes.takeBytes())
        : await compute(_decode, bytes.takeBytes());
    if (_status < 200 || _status >= 300)
      throw ClientFailure.response(data, _status);
    return data;
  }

  Stream<ClientEvent> events(Uint8List first) async* {
    var chunk = await _header(first);
    if (_status != 200 ||
        _fields['content-type']?.split(';').first != 'text/event-stream' ||
        _fields.containsKey('content-length'))
      throw const FormatException();
    final line = BytesBuilder(copy: false);
    var type = '';
    Json? data;
    while (true) {
      var start = 0;
      for (int i = 0; i < chunk.length; i++) {
        if (chunk[i] != 10) continue;
        line.add(Uint8List.sublistView(chunk, start, i));
        start = i + 1;
        if (line.length > _maxEvent) throw const FormatException();
        final text = utf8.decode(line.takeBytes()).trimRight();
        if (text.startsWith('event: ')) {
          type = text.substring(7);
        } else if (text.startsWith('data: ')) {
          final decoded = jsonDecode(text.substring(6));
          if (decoded is! Json) throw const FormatException();
          data = decoded;
        } else if (text.isEmpty) {
          if (data != null && type.isNotEmpty) yield ClientEvent(type, data);
          type = '';
          data = null;
        }
      }
      line.add(Uint8List.sublistView(chunk, start));
      if (line.length > _maxEvent) throw const FormatException();
      chunk = await _next().timeout(const Duration(seconds: 65));
      if (chunk.isEmpty) throw const ClientFailure('not_connected');
    }
  }
}
