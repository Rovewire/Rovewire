import 'dart:async';
import 'dart:convert';
import 'dart:js_interop';

import 'package:rovewire_ui/client.dart';
import 'package:web/web.dart' as web;

class BrowserStorage implements ClientStorage {
  static const _prefix = 'rovewire.flutter.v1.';
  @override
  Future<String?> read(String key) async =>
      web.window.localStorage.getItem('$_prefix$key');
  @override
  Future<void> write(String key, String? value) async {
    final store = web.window.localStorage;
    if (value == null) {
      store.removeItem('$_prefix$key');
    } else {
      store.setItem('$_prefix$key', value);
    }
  }
}

/// Same-origin service transport. Browser authorizations are held in memory
/// only for the lifespan of the event stream which supplied their client ID.
class BrowserChannel implements WorkbenchChannel {
  int _generation = 0;
  String _client = '', _session = '';
  web.EventSource? _source;
  final _transfers = <web.AbortController>{};

  void _reset() {
    _generation++;
    _client = _session = '';
    _source?.close();
    _source = null;
    for (final request in _transfers) {
      request.abort();
    }
    _transfers.clear();
  }

  @override
  Stream<ClientEvent> connect() {
    _reset();
    final generation = _generation;
    final source = _source = web.EventSource('/api/events');
    final stream = StreamController<ClientEvent>(
      onCancel: () {
        if (generation == _generation) _reset();
      },
    );
    void fail(ClientFailure failure) {
      if (generation != _generation) return;
      _reset();
      stream.addError(failure);
      unawaited(stream.close());
    }

    for (final type in const [
      'hello',
      'changed',
      'connections.changed',
      'catalog.changed',
      'status.changed',
      'service.stopping',
    ]) {
      source.addEventListener(
        type,
        ((web.MessageEvent event) {
          if (generation != _generation) return;
          try {
            final value = (event.data as JSString).toDart;
            final payload = value.isEmpty
                ? const <String, dynamic>{}
                : object(jsonDecode(value));
            if (type == 'hello') {
              if (_client.isNotEmpty ||
                  payload['revision'] != 3 ||
                  string(payload['id']).isEmpty) {
                return fail(const ClientFailure('incompatible'));
              }
              _client = string(payload['id']);
            }
            stream.add(ClientEvent(type, payload));
          } catch (_) {
            if (type == 'hello') fail(const ClientFailure('invalid_response'));
          }
        }).toJS,
      );
    }
    source.onerror = ((web.Event _) => fail(
      const ClientFailure('not_connected'),
    )).toJS;
    return stream.stream;
  }

  @override
  Future<Json> request(ClientRequest request) async {
    if (_client.isEmpty || (!request.isRead && _session.isEmpty))
      throw const ClientFailure('session_required');
    final generation = _generation;
    final headers = web.Headers()
      ..set('Accept', 'application/json')
      ..set('X-Rovewire-Client', _client);
    if (!request.isRead) {
      headers.set('X-Rovewire-Session', _session);
      headers.set('Content-Type', 'application/json');
    }
    final controller = web.AbortController();
    _transfers.add(controller);
    final limit = Timer(request.timeout, () => controller.abort());
    try {
      final response = await web.window
          .fetch(
            request.location.toJS,
            web.RequestInit(
              method: request.isRead ? 'GET' : 'POST',
              headers: headers,
              cache: 'no-store',
              credentials: 'same-origin',
              mode: 'same-origin',
              redirect: 'error',
              body: request.isRead ? null : jsonEncode(request.body).toJS,
              signal: controller.signal,
            ),
          )
          .toDart;
      final raw = (await response.text().toDart).toDart;
      if (generation != _generation)
        throw ClientFailure('changed', unknown: !request.isRead);
      final value = raw.isEmpty ? null : jsonDecode(raw);
      if (!response.ok) {
        if (response.status == 403 && value == null)
          throw const ClientFailure('session_required');
        throw ClientFailure.response(object(value), response.status);
      }
      if (value is! Json)
        throw ClientFailure('invalid_response', unknown: !request.isRead);
      if (request.endpoint == Endpoint.status) {
        _session = response.headers.get('X-Rovewire-Session') ?? '';
        if (_session.isEmpty) throw const ClientFailure('session_required');
      }
      return value;
    } on ClientFailure {
      rethrow;
    } catch (_) {
      throw ClientFailure(
        controller.signal.aborted ? 'timeout' : 'not_connected',
        unknown: !request.isRead,
      );
    } finally {
      limit.cancel();
      _transfers.remove(controller);
    }
  }

  @override
  Future<void> close() async => _reset();
}
