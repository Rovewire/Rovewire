import 'dart:async';
import 'dart:convert';
import 'dart:io';

import 'package:rovewire_ui/src/core/channel.dart';
import 'package:rovewire_ui/src/core/json.dart';
import 'package:rovewire_ui/src/core/storage.dart';

class MemoryStore implements ClientStorage {
  final data = <String, String>{};
  bool fail = false;
  @override
  Future<String?> read(String key) async => data[key];
  @override
  Future<void> write(String key, String? value) async {
    if (fail) throw const FileSystemException();
    if (value == null) {
      data.remove(key);
    } else {
      data[key] = value;
    }
  }
}

typedef Handle = FutureOr<Json?> Function(ClientRequest request);

/// Replay a service fixture in memory. No fallback to a live host.
class Hub implements WorkbenchChannel {
  Hub() {
    final row = rows.first;
    final second = {
      ...row,
      'boundKey': 'binding-b',
      'sessionId': 'session-b',
      'title': '独立的会话',
      'nativeHandle': 'history-b',
    };
    (catalog['sessions'] as List).add(second);
    snapshots['binding-a'] = object(fixture['session']);
    snapshots['binding-b'] = {
      ...object(jsonDecode(jsonEncode(snapshots.values.first))),
      ...second,
      'key': 'binding-b',
      'bindingId': 'binding-b',
    };
  }
  final fixture = object(
    jsonDecode(File('test/fixtures/r3.json').readAsStringSync()),
  );
  final requests = <ClientRequest>[];
  final snapshots = <String, Json>{};
  Json get catalog => object(fixture['catalog']);
  List<Json> get rows => objects(catalog['sessions']);
  Json get status => object(fixture['status']);
  StreamController<ClientEvent>? _events;
  Handle? handle;
  int count(String action) => requests.where((r) => r.action == action).length;
  void emit(String type, Json data) => _events!.add(ClientEvent(type, data));
  @override
  Stream<ClientEvent> connect() {
    final events = _events = StreamController<ClientEvent>();
    events.add(ClientEvent('hello', object(fixture['hello'])));
    return events.stream;
  }

  Json accepted(ClientRequest r) {
    final id = r.body['requestId'];
    return {
      'status': 'ok',
      'requestId': id,
      'snapshot': snapshots[r.key],
      'result': {
        'receipt': {...object(fixture['receipt']), 'receipt_id': id},
      },
    };
  }

  @override
  Future<Json> request(ClientRequest r) async {
    requests.add(r);
    final value = await handle?.call(r);
    if (value != null) return value;
    return switch (r.endpoint) {
      Endpoint.status => status,
      Endpoint.catalog => catalog,
      Endpoint.subscribe => {'status': 'ok'},
      Endpoint.session when r.action == 'snapshot' => {
        'session': snapshots[r.key],
      },
      Endpoint.session when r.action == 'submit' => accepted(r),
      _ => throw const ClientFailure('invalid_request'),
    };
  }

  @override
  Future<void> close() async => _events?.close();
}
