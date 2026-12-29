import 'dart:async';
import 'dart:collection';
import 'package:flutter/services.dart';
import 'package:rovewire_ui/client.dart';
import 'response.dart';

class _Lane {
  _Lane(this.channel, this.number, this.id);
  final MethodChannel channel;
  final int number, id;
  bool sent = false, ended = false;
  Map<String, Object> get args => {'lane': number, 'id': id};

  Future<Uint8List> transfer([Uint8List? bytes]) async {
    if (ended) throw const ClientFailure('changed');
    sent = true;
    final result = await channel.invokeMethod<Uint8List>(
      bytes == null ? 'next' : 'begin',
      {...args, if (bytes != null) 'bytes': bytes},
    );
    if (ended || result == null) throw const ClientFailure('not_connected');
    if (result.isEmpty) ended = true;
    return result;
  }

  void cancel() {
    if (ended) return;
    ended = true;
    if (sent)
      unawaited(
        channel.invokeMethod<void>('cancel', args).catchError((Object _) {}),
      );
  }
}

/// The private channel has no socket address or launch credentials. Pending
/// operations belong to one subscription and cannot cross a reconnection.
class DesktopChannel implements WorkbenchChannel {
  DesktopChannel({
    this.transport = const MethodChannel('rovewire/data.v1'),
    this.onCompletion,
  });
  final void Function()? onCompletion;
  final _completions = <String>{};
  static final _uuid = RegExp(r'^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$');
  final MethodChannel transport;
  final _active = <int, _Lane>{};
  final _waiting = Queue<Completer<_Lane>>();
  int _serial = 0, _generation = 0;
  String _client = '';
  StreamController<ClientEvent>? _events;

  _Lane _claim(int index) =>
      _active[index] = _Lane(transport, index, ++_serial);
  void _reset() {
    _generation++;
    _client = '';
    final old = _events;
    _events = null;
    for (final lane in _active.values) {
      lane.cancel();
    }
    _active.clear();
    while (_waiting.isNotEmpty) {
      _waiting.removeFirst().completeError(const ClientFailure('changed'));
    }
    unawaited(old?.close());
  }

  @override
  Stream<ClientEvent> connect() {
    _reset();
    final generation = _generation;
    final stream = _events = StreamController<ClientEvent>(
      onCancel: () {
        if (generation == _generation) _reset();
      },
    );
    final lane = _claim(0);
    Future<void> subscribe() async {
      try {
        final packet = await requestBytes(null, '');
        final first = await lane.transfer(packet);
        await for (final event in ReplyReader(lane.transfer).events(first)) {
          if (generation != _generation) return;
          if (event.type == 'hello') {
            final id = string(event.data['id']);
            if (_client.isNotEmpty ||
                !ClientEvent.acceptsHello(event.data) ||
                !_uuid.hasMatch(id)) {
              throw const ClientFailure('incompatible');
            }
            _client = id;
          } else if (_client.isEmpty) {
            throw const ClientFailure('invalid_response');
          }
          if (event.type == 'turn.completed') {
            // A hint carries only a deduplication ID, never a transcript or
            // a title. Consume it without waking the hidden workbench.
            final id = string(event.data['id']);
            if (event.data.length == 1 &&
                _uuid.hasMatch(id) &&
                _completions.add(id)) {
              if (_completions.length > 128)
                _completions.remove(_completions.first);
              onCompletion?.call();
            }
            continue;
          }
          stream.add(event);
        }
      } catch (error) {
        if (generation != _generation) return;
        stream.addError(
          error is ClientFailure ? error : const ClientFailure('not_connected'),
        );
        _reset();
      }
    }

    unawaited(subscribe());
    return stream.stream;
  }

  Future<_Lane> _acquire(Duration timeout) {
    for (int i = 1; i <= 5; i++) {
      if (!_active.containsKey(i)) return Future.value(_claim(i));
    }
    if (_waiting.length >= 32) throw const ClientFailure('backpressure');
    final waiter = Completer<_Lane>();
    _waiting.add(waiter);
    return waiter.future.timeout(
      timeout,
      onTimeout: () {
        _waiting.remove(waiter);
        throw const ClientFailure('timeout');
      },
    );
  }

  void _release(_Lane lane) {
    if (_active[lane.number] != lane) return;
    lane.cancel();
    _active.remove(lane.number);
    if (_waiting.isNotEmpty)
      _waiting.removeFirst().complete(_claim(lane.number));
  }

  @override
  Future<Json> request(ClientRequest request) async {
    if (_client.isEmpty) throw const ClientFailure('session_required');
    final generation = _generation;
    final client = _client;
    final time = Stopwatch()..start();
    final lane = await _acquire(request.timeout);
    bool getUnknown() => !request.isRead && lane.sent;
    Future<Json> send() async {
      final data = await requestBytes(request, client);
      if (generation != _generation || lane.ended)
        throw const ClientFailure('changed');
      final first = await lane.transfer(data);
      final result = await ReplyReader(lane.transfer).json(first);
      if (generation != _generation)
        throw ClientFailure('changed', unknown: getUnknown());
      return result;
    }

    try {
      final remaining = request.timeout - time.elapsed;
      if (remaining <= Duration.zero) throw const ClientFailure('timeout');
      return await send().timeout(remaining);
    } on TimeoutException {
      throw ClientFailure('timeout', unknown: getUnknown());
    } on FormatException {
      throw ClientFailure('invalid_response', unknown: getUnknown());
    } on ClientFailure {
      if (generation != _generation)
        throw ClientFailure('changed', unknown: getUnknown());
      rethrow;
    } catch (_) {
      throw ClientFailure('not_connected', unknown: getUnknown());
    } finally {
      _release(lane);
    }
  }

  @override
  Future<void> close() async => _reset();
}
